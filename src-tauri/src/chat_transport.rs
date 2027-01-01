//! Direct-message and file transport primitives. Content is never sent outside TLS.
use std::{collections::HashSet, fs::{self, File, OpenOptions}, io::{self, Read, Seek, SeekFrom, Write}, net::{SocketAddr, TcpStream}, path::{Path, PathBuf}, sync::{Arc, Mutex, OnceLock}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use rustls::{ClientConnection, ServerConnection, StreamOwned, pki_types::ServerName};
use crate::{certificate, files, identity::Identity, protocol::{self, Payload, ReadyGate}, shake, storage::{DirectMessage, FileOfferDecision, GroupFileDecision, GroupDispatch, IncomingResult, Store}, tls};

pub const CHAT_PREFACE: &[u8] = b"QBIRD-CHAT/1\n";
const SESSION_TIMEOUT: Duration = Duration::from_secs(15);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);
/// Raw chunk frames are length-prefixed and never pass through JSON.
pub const CHUNK_SIZE: usize = 256 * 1024;
/// Report progress every chunk instead of every megabyte: a few-KB file used
/// to jump straight from 0 to 100 with no visible movement at all.
const PROGRESS_STEP: u64 = 64 * 1024;
/// Mixed-message images skip the accept prompt, so cap them well below the
/// ordinary file limit to keep auto-accepted bytes bounded.
const MIXED_IMAGE_AUTO_ACCEPT_MAX: u64 = 20 * 1024 * 1024;

/// Apply an absolute deadline to every underlying socket operation. Each long
/// operation (file chunks) resets it, so a stalled peer still fails promptly.
pub struct DeadlineStream {
    socket: TcpStream,
    deadline: Instant,
}

impl DeadlineStream {
    pub fn new(socket: TcpStream) -> io::Result<Self> {
        socket.set_nonblocking(false)?;
        Ok(Self { socket, deadline: Instant::now() + SESSION_TIMEOUT })
    }

    fn remaining(&self) -> io::Result<Duration> {
        self.deadline.checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero())
            .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "session timed out"))
    }

    pub fn touch(&mut self) { self.deadline = Instant::now() + SESSION_TIMEOUT; }
    fn touch_chunk(&mut self) { self.deadline = Instant::now() + CHUNK_TIMEOUT; }
}

impl Read for DeadlineStream {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        self.socket.set_read_timeout(Some(self.remaining()?))?;
        self.socket.read(data)
    }
}

impl Write for DeadlineStream {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.socket.set_write_timeout(Some(self.remaining()?))?;
        self.socket.write(data)
    }
    fn flush(&mut self) -> io::Result<()> { self.socket.flush() }
}

/// Both endpoints announce readiness after TLS starts; no content is sent first.
pub fn exchange_ready(stream: &mut (impl Read + Write)) -> io::Result<ReadyGate> {
    let mut gate = ReadyGate::default();
    let ready = Payload::Ready {};
    gate.outbound(&ready)?;
    protocol::write_frame(&mut *stream, &ready)?;
    let incoming = protocol::read_frame(&mut *stream)?;
    gate.inbound(&incoming)?;
    if incoming != ready { return Err(io::Error::new(io::ErrorKind::InvalidData, "ready expected")); }
    Ok(gate)
}

type ChatResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// Peers that rejected a forward entry thumbnail. Older builds deserialize
/// `ForwardEntry` with `deny_unknown_fields`, so one unknown `preview` field
/// invalidates the whole frame; without a fallback the card stays pending and
/// is retried forever. After the first rejection the peer is remembered and
/// bundles are sent without thumbnails, which those builds render as before.
fn preview_unsupported() -> &'static Mutex<HashSet<String>> {
    static PEERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    PEERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn preview_allowed(peer: &str) -> bool {
    preview_unsupported().lock().map(|peers| !peers.contains(peer)).unwrap_or(true)
}

fn mark_preview_unsupported(peer: &str) {
    if let Ok(mut peers) = preview_unsupported().lock() {
        if peers.insert(peer.to_owned()) {
            // Logged once per peer and without identifiers so a stuck card can
            // be explained later from the in-app log page.
            crate::log_warn!("对方版本较旧，聊天记录卡片已改用无缩略图方式发送");
        }
    }
}

/// Thumbnails are the only optional part of a bundle; dropping them keeps the
/// card (and its text/file entries) readable by builds without the field.
fn without_previews(entries: Vec<protocol::ForwardEntry>) -> Vec<protocol::ForwardEntry> {
    entries.into_iter().map(|mut entry| { entry.preview = None; entry }).collect()
}
fn invalid(message: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, message) }

fn unix_now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs()).ok()
        .and_then(|seconds| i64::try_from(seconds).ok()).unwrap_or(0)
}

/// Raw chunk framing: a zero-length frame terminates the stream.
fn write_chunk(stream: &mut impl Write, data: &[u8]) -> io::Result<()> {
    if data.len() > CHUNK_SIZE { return Err(invalid("chunk too large")); }
    stream.write_all(&(data.len() as u32).to_be_bytes())?;
    if !data.is_empty() { stream.write_all(data)?; }
    stream.flush()
}

fn read_chunk(stream: &mut impl Read, buffer: &mut [u8]) -> io::Result<usize> {
    let mut header = [0u8; 4];
    stream.read_exact(&mut header)?;
    let length = u32::from_be_bytes(header) as usize;
    if length > CHUNK_SIZE || length > buffer.len() { return Err(invalid("invalid chunk length")); }
    if length > 0 { stream.read_exact(&mut buffer[..length])?; }
    Ok(length)
}

#[cfg(all(test, windows))]
#[path = "chat_transport_tests.rs"]
mod tests;

/// Handle all messages of one incoming authenticated session, including files.
pub fn accept_one(identity: &Identity, store: &Mutex<Store>, socket: TcpStream) -> ChatResult<()> {
    let self_id = identity.fingerprint();
    let trusted = {
        let db = store.lock().map_err(|_| invalid("store unavailable"))?;
        let mut trusted: std::collections::BTreeSet<String> = db.list_contacts()?.into_iter()
            .filter(|contact| contact.trust_state == "verified").map(|contact| contact.fingerprint).collect();
        for member in db.avatar_group_peers(&self_id)? {
            if trusted.len() >= 65_536 { break; }
            trusted.insert(member);
        }
        trusted.into_iter().collect()
    };
    let config = Arc::new(tls::server_config(identity, trusted)?);
    let mut socket = DeadlineStream::new(socket)?;
    let mut preface = vec![0; CHAT_PREFACE.len()];
    socket.read_exact(&mut preface)?;
    if preface != CHAT_PREFACE { return Err(invalid("invalid chat preface").into()); }
    let mut stream = StreamOwned::new(ServerConnection::new(config)?, socket);
    while stream.conn.is_handshaking() { stream.conn.complete_io(&mut stream.sock)?; }
    let chain = stream.conn.peer_certificates().ok_or_else(|| invalid("missing client certificate"))?;
    if chain.len() != 1 { return Err(invalid("invalid certificate chain").into()); }
    let peer = certificate::fingerprint(chain[0].as_ref()).map_err(invalid)?;
    let mut gate = exchange_ready(&mut stream)?;
    loop {
        stream.sock.touch();
        let incoming = match protocol::read_frame(&mut stream) {
            Ok(payload) => payload,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) if error.kind() == io::ErrorKind::ConnectionReset => break,
            Err(error) => return Err(error.into()),
        };
        gate.inbound(&incoming)?;
        // A peer's removal notice must be accepted even though the sender is
        // (about to be) a removed contact on our side; it is the frame that
        // *makes* it removed. Identity still comes from the TLS certificate.
        if !matches!(incoming, Payload::ProfileAvatarRequest { .. } | Payload::ContactRemoved { .. })
            && !store.lock().map_err(|_| invalid("store unavailable"))?.is_verified(&peer)? {
            return Err(invalid("unverified chat peer").into());
        }
        match incoming {
            Payload::Text { id, body, created_at, logical, reply_to, reply_sender, reply_preview } => {
                // A shake is an ephemeral signal: no history row, no normal notice.
                // The receive switch is persisted as a ui_ pref and defaults to on.
                if shake::is_shake(&body) {
                    let setting = store.lock().map_err(|_| invalid("store unavailable"))?
                        .get_setting(shake::RECEIVE_SETTING)
                        .map_err(|_| invalid("store unavailable"))?;
                    let enabled = shake::receive_enabled(setting.as_deref());
                    if enabled { shake::incoming(&peer); }
                } else {
                    let result = store.lock().map_err(|_| invalid("store unavailable"))?
                        .receive_direct_with_reply(&peer, &id, &body, created_at, logical,
                            reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref())?;
                    if !matches!(result, crate::storage::IncomingResult::Inserted | crate::storage::IncomingResult::Duplicate) {
                        return Err(invalid("message rejected").into());
                    }
                    if result == IncomingResult::Inserted {
                        crate::notice::incoming("direct", &peer, crate::notice::preview(&body));
                    }
                }
                let ack = Payload::Ack { id };
                gate.outbound(&ack)?;
                protocol::write_frame(&mut stream, &ack)?;
            }
            Payload::ForwardDirect { id, title, entries, body, created_at, logical, .. } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_direct_with_reply(&peer, &id, &body, created_at, logical, None, None, None)?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate) {
                    return Err(invalid("message rejected").into());
                }
                if result == IncomingResult::Inserted {
                    let guard = store.lock().map_err(|_| invalid("store unavailable"))?;
                    guard.store_forward_entries(&id, &entries)?;
                    drop(guard);
                    crate::notice::incoming("direct", &peer, crate::notice::preview(&title));
                }
                let ack = Payload::Ack { id };
                gate.outbound(&ack)?;
                protocol::write_frame(&mut stream, &ack)?;
            }
            Payload::FileOffer { id, name, size, sha256, created_at, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content } => {
                receive_file(&mut stream, &mut gate, store, &peer,
                    FileOffer { id, name, size, sha256, created_at, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content })?;
            }
            Payload::GroupText { id, group_id, name, owner, members, body, created_at, logical, reply_to, reply_sender, reply_preview, mentions } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group(&self_id, &peer, &group_id, &name, &owner, &members, &id, &body, created_at, logical,
                        reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref(), &mentions, unix_now())?;
                // NotMember is acknowledged so a removed member stops being retried.
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group message rejected").into());
                }
                if result == IncomingResult::Inserted {
                    crate::notice::incoming("group", &group_id, crate::notice::preview(&body));
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::ForwardGroup { id, group_id, name, owner, members, title, entries, body, created_at, logical, .. } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group(&self_id, &peer, &group_id, &name, &owner, &members, &id, &body, created_at, logical,
                        None, None, None, &[], unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group message rejected").into());
                }
                if result == IncomingResult::Inserted {
                    let guard = store.lock().map_err(|_| invalid("store unavailable"))?;
                    guard.store_forward_entries(&id, &entries)?;
                    drop(guard);
                    crate::notice::incoming("group", &group_id, crate::notice::preview(&title));
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupFileOffer { id, group_id, name, owner, members, file_name, size, sha256, created_at, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content } => {
                receive_group_file(&mut stream, &mut gate, store, &self_id, &peer, GroupFilePayload {
                    id, group_id, name, owner, members, file_name, size, sha256, created_at, logical, batch_id, caption,
                    reply_to, reply_sender, reply_preview, mixed_content,
                })?;
            }
            Payload::GroupUpdate { id, group_id, name, owner, members } => {
                // Members-list updates reuse this payload; only a first invite
                // (we are not an active member yet) should raise a notice.
                let first_invite = store.lock().map_err(|_| invalid("store unavailable"))?
                    .group_membership(&group_id, &self_id).ok().flatten() != Some(true);
                let payload = serde_json::json!({ "name": name, "owner": owner, "members": members }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "invite", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group update rejected").into());
                }
                // A first invite leaves a pending group_invitations row instead of
                // joining immediately; without a notice the invitee never learns
                // that anything arrived unless they happen to open Contacts.
                if first_invite && result == IncomingResult::Inserted {
                    crate::notice::incoming("invite", &group_id, crate::notice::preview(&name));
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupRemove { id, group_id } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "remove", &group_id, "{}", unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group removal rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupLeave { id, group_id, member } => {
                let payload = serde_json::json!({ "member": member }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "leave", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group leave rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupTransfer { id, group_id, name, owner, members } => {
                let payload = serde_json::json!({ "name": name, "owner": owner, "members": members }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "transfer", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group transfer rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupDissolve { id, group_id } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "dissolve", &group_id, "{}", unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group dissolve rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupNotice { id, group_id, notice } => {
                let payload = serde_json::json!({ "notice": notice }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "notice", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group notice rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupRole { id, group_id, member, role } => {
                let payload = serde_json::json!({ "member": member, "role": role }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "role", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group role rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupHistorySync { id, group_id, from, from_name, synced_at, messages, truncated } => {
                let payload = serde_json::json!({
                    "from": from, "from_name": from_name, "synced_at": synced_at,
                    "messages": messages, "truncated": truncated,
                }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "history", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("history handover rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::RecallDirect { id, message_id } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_recall_direct(&self_id, &peer, &message_id, unix_now())?;
                if result == IncomingResult::Unverified {
                    return Err(invalid("recall rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::RecallGroup { id, group_id, message_id } => {
                let payload = serde_json::json!({ "message_id": message_id }).to_string();
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_control(&self_id, &peer, "recall", &group_id, &payload, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate | IncomingResult::NotMember) {
                    return Err(invalid("group recall rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::RecallDirectPlaceholder { id, message_id, created_at, logical } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_direct_placeholder(&self_id, &peer, &message_id, created_at, logical, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate) {
                    return Err(invalid("recall placeholder rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::RecallGroupPlaceholder { id, group_id, message_id, created_at, logical } => {
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_placeholder(&self_id, &peer, &group_id, &message_id, created_at, logical, unix_now())?;
                // A pending invitation can make a legitimate recipient not yet a member.
                // Do not acknowledge until they accept and the placeholder is stored.
                if !matches!(result, IncomingResult::Inserted | IncomingResult::Duplicate) {
                    return Err(invalid("group recall placeholder rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            // Search replies are acknowledged by the caller; a stray ack is harmless.
            Payload::Ack { .. } => {}
            Payload::GroupSearch { id, query } => {
                let groups = store.lock().map_err(|_| invalid("store unavailable"))?
                    .search_known_groups(&self_id, &query)?;
                let result = Payload::GroupSearchResult { id, groups };
                gate.outbound(&result)?;
                protocol::write_frame(&mut stream, &result)?;
            }
            Payload::GroupJoinRequest { id, group_id, name } => {
                let recorded = store.lock().map_err(|_| invalid("store unavailable"))?
                    .record_join_request(&self_id, &peer, &group_id, &name, unix_now())?;
                if recorded {
                    acknowledge(&mut stream, &mut gate, &id)?;
                } else {
                    let again = Payload::GroupJoinReject { id: id.clone(), group_id };
                    gate.outbound(&again)?;
                    protocol::write_frame(&mut stream, &again)?;
                }
            }
            Payload::ProfileName { name } => {
                store.lock().map_err(|_| invalid("store unavailable"))?
                    .update_contact_display_name(&peer, &name)
                    .map_err(|_| invalid("store unavailable"))?;
            }
            Payload::ProfileAvatarRequest { id } => {
                let db = store.lock().map_err(|_| invalid("store unavailable"))?;
                if !db.avatar_authorized(&self_id, &peer)? { return Err(invalid("avatar access denied").into()); }
                let png = crate::avatar::load(db.data_dir()).map_err(|_| invalid("avatar unavailable"))?.unwrap_or_default();
                let reply = Payload::ProfileAvatarResponse { id, size: png.len() as u32 };
                gate.outbound(&reply)?;
                protocol::write_frame(&mut stream, &reply)?;
                for chunk in png.chunks(CHUNK_SIZE) { write_chunk(&mut stream, chunk)?; }
                write_chunk(&mut stream, &[])?;
                return Ok(());
            }
            Payload::GroupAvatarRequest { id, group_id } => {
                // Only active members may read the group's avatar. Everyone
                // else gets the same empty reply as a group without one, so
                // the endpoint never confirms the group exists.
                let png = {
                    let db = store.lock().map_err(|_| invalid("store unavailable"))?;
                    if db.group_member_active(&group_id, &peer).unwrap_or(false) {
                        db.group_avatar(&group_id).ok().flatten()
                    } else {
                        None
                    }
                };
                let reply = Payload::GroupAvatar { id, group_id, png: png.map(|bytes| crate::base64::encode(&bytes)).unwrap_or_default() };
                gate.outbound(&reply)?;
                protocol::write_frame(&mut stream, &reply)?;
            }
            Payload::GroupAvatar { id, group_id, png } => {
                let bytes = crate::base64::decode(&png).ok_or_else(|| invalid("invalid avatar encoding"))?;
                let result = store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_group_avatar(&self_id, &peer, &group_id, if bytes.is_empty() { None } else { Some(&bytes) }, unix_now())?;
                if !matches!(result, IncomingResult::Inserted | IncomingResult::NotMember) {
                    return Err(invalid("group avatar rejected").into());
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::GroupJoinReject { id, group_id } => {
                store.lock().map_err(|_| invalid("store unavailable"))?
                    .reject_out_join_request(&self_id, &group_id)?;
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::TaskEvent { id, to, event } => {
                // Task events are control data: apply locally (idempotent), never
                // touch chat history or unread counts. Ack so retries stop.
                if to.is_empty() || to == self_id {
                    let _ = crate::task_sync_net::handle_incoming(&event, &peer);
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::MomentsEvent { id, to, event } => {
                // Moments events are control data. The author answers pull
                // requests with a visibility-filtered snapshot; reactions and
                // invalidate notices are applied to volatile memory only.
                // Nothing here enters chat history or unread counts.
                if to.is_empty() || to == self_id {
                    let _ = crate::moments_sync::handle_incoming(
                        &event, &peer, &self_id,
                    );
                }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::ContactRemoved { id, at } => {
                // The authenticated sender removed us. Tombstone it and record
                // the direction so the chat page can show "removed you". Local
                // history is untouched and no notice/unread row is created.
                store.lock().map_err(|_| invalid("store unavailable"))?
                    .receive_contact_removed(&peer, at)?;
                acknowledge(&mut stream, &mut gate, &id)?;
                // The DB is sealed, but an already-open page still holds the
                // old state in memory. Push the change so its banner appears
                // and its composer closes without a manual reopen.
                crate::notice::contact_removed(&peer, at);
                crate::log_info!("contact removal accepted from {}", &peer[..peer.len().min(16)]);
            }
            Payload::Typing { id, group_id } => {
                // Ephemeral typing hint: never stored, never creates unread or
                // a notice. For group chats only accept from an active member.
                let allowed = if group_id.is_empty() {
                    true
                } else {
                    store.lock().map_err(|_| invalid("store unavailable"))?
                        .group_membership(&group_id, &peer).ok().flatten() == Some(true)
                };
                if allowed { crate::notice::typing(&peer, &group_id); }
                acknowledge(&mut stream, &mut gate, &id)?;
            }
            Payload::QroostShares { id } => {
                let shares = store.lock().map_err(|_| invalid("store unavailable"))?
                    .qroost_visible_infos(&self_id, &peer)
                    .map_err(|_| invalid("qroost shares unavailable"))?;
                let reply = Payload::QroostSharesResult { id, shares };
                gate.outbound(&reply)?;
                protocol::write_frame(&mut stream, &reply)?;
            }
            Payload::QroostBrowse { id, share_id, path } => {
                let entries = match qroost_authorized_grant(store, &self_id, &share_id, &peer)? {
                    Some((_, root)) => qroost_resolve(&root, &path)
                        .and_then(|dir| qroost_list_dir(&root, &dir, &path).ok())
                        .unwrap_or_default(),
                    None => Vec::new(),
                };
                let reply = Payload::QroostListing { id, share_id, path, entries };
                gate.outbound(&reply)?;
                protocol::write_frame(&mut stream, &reply)?;
            }
            Payload::QroostRead { id, share_id, path, offset } => {
                let grant = qroost_authorized_grant(store, &self_id, &share_id, &peer)?;
                let Some((_, root)) = grant else {
                    // Denied: answer with a zero-size `QroostFile` and end.
                    let reply = Payload::QroostFile { id, size: 0, sha256: "0".repeat(64) };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    return Ok(());
                };
                let Some(target) = qroost_resolve(&root, &path) else { return Err(invalid("invalid share path").into()); };
                let metadata = fs::metadata(&target).map_err(|_| invalid("share file missing"))?;
                if !metadata.is_file() || metadata.len() == 0 || metadata.len() > protocol::MAX_FILE_BYTES {
                    return Err(invalid("share file unsupported").into());
                }
                let size = metadata.len();
                let sha256 = files::sha256_file(&target).map_err(|_| invalid("share hash failed"))?;
                let reply = Payload::QroostFile { id: id.clone(), size, sha256 };
                gate.outbound(&reply)?;
                protocol::write_frame(&mut stream, &reply)?;
                let mut file = File::open(&target)?;
                if offset > 0 { file.seek(SeekFrom::Start(offset))?; }
                let mut buffer = vec![0u8; CHUNK_SIZE];
                let mut sent = offset;
                while sent < size {
                    let wanted = std::cmp::min(CHUNK_SIZE as u64, size - sent) as usize;
                    let read = file.read(&mut buffer[..wanted])?;
                    if read == 0 { break; }
                    stream.sock.touch_chunk();
                    write_chunk(&mut stream, &buffer[..read])?;
                    sent += read as u64;
                }
                write_chunk(&mut stream, &[])?;
                return Ok(());
            }
            Payload::QroostWrite { id, share_id, path, size, sha256, base_sha256 } => {
                // Authorization is keyed by the TLS-authenticated peer fingerprint
                // (`peer` comes from the pinned client certificate), never by the
                // source IP address or a payload-claimed identity.
                let grant = qroost_authorized_grant(store, &self_id, &share_id, &peer)?;
                let Some((grant, root)) = grant else {
                    let reply = Payload::QroostWriteReject { id, reason: "untrusted".into() };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    continue;
                };
                if grant.permission != "readwrite" {
                    let reply = Payload::QroostWriteReject { id, reason: "declined".into() };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    continue;
                }
                let Some(target) = qroost_resolve(&root, &path) else {
                    let reply = Payload::QroostWriteReject { id, reason: "invalid".into() };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    continue;
                };
                if target.is_dir() {
                    let reply = Payload::QroostWriteReject { id, reason: "invalid".into() };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    continue;
                }
                // Conflict check: an existing file must match what the writer
                // last read; a missing file must not claim a base hash.
                let existing_sha = if target.is_file() { files::sha256_file(&target).ok() } else { None };
                let conflict = match (&existing_sha, &base_sha256) {
                    (Some(current), Some(base)) => current != base,
                    (None, None) => false,
                    _ => true,
                };
                if conflict {
                    let reply = Payload::QroostWriteReject { id, reason: "conflict".into() };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    continue;
                }
                // Quota: replacing the same path only charges the growth.
                let previous = store.lock().map_err(|_| invalid("store unavailable"))?
                    .qroost_file_size(&share_id, &grant.principal_kind, &grant.principal, &path)
                    .unwrap_or(0);
                let used = store.lock().map_err(|_| invalid("store unavailable"))?
                    .qroost_used_bytes(&share_id, &grant.principal_kind, &grant.principal)
                    .unwrap_or(0);
                let after = used.saturating_sub(previous).saturating_add(size as i64);
                if grant.quota_bytes > 0 && after > grant.quota_bytes {
                    let reply = Payload::QroostWriteReject { id, reason: "no_space".into() };
                    gate.outbound(&reply)?;
                    protocol::write_frame(&mut stream, &reply)?;
                    continue;
                }
                let accept = Payload::QroostWriteAccept { id: id.clone() };
                gate.outbound(&accept)?;
                protocol::write_frame(&mut stream, &accept)?;
                let partial = target.with_file_name(format!(".{}.qroost-part", id));
                let result: io::Result<()> = (|| {
                    let mut file = File::create(&partial)?;
                    let mut buffer = vec![0u8; CHUNK_SIZE];
                    let mut received = 0u64;
                    loop {
                        stream.sock.touch_chunk();
                        let count = read_chunk(&mut stream, &mut buffer)?;
                        if count == 0 { break; }
                        received += count as u64;
                        if received > size { return Err(invalid("qroost upload exceeds declared size")); }
                        file.write_all(&buffer[..count])?;
                    }
                    if received != size { return Err(invalid("qroost upload incomplete")); }
                    file.sync_all()?;
                    drop(file);
                    let actual = files::sha256_file(&partial)?;
                    if actual != sha256 { return Err(invalid("qroost upload checksum mismatch")); }
                    if target.exists() { files::remove_quietly(&target); }
                    fs::rename(&partial, &target)?;
                    Ok(())
                })();
                let done = match result {
                    Ok(()) => {
                        let recorded = store.lock().map_err(|_| invalid("store unavailable"))?
                            .qroost_record_file(&share_id, &grant.principal_kind, &grant.principal,
                                &path, size as i64, &sha256, unix_now());
                        if recorded.is_err() {
                            files::remove_quietly(&partial);
                            Payload::QroostWriteResult { id, ok: false, reason: Some("invalid".into()) }
                        } else {
                            Payload::QroostWriteResult { id, ok: true, reason: None }
                        }
                    }
                    Err(_) => {
                        files::remove_quietly(&partial);
                        Payload::QroostWriteResult { id, ok: false, reason: Some("invalid".into()) }
                    }
                };
                gate.outbound(&done)?;
                protocol::write_frame(&mut stream, &done)?;
            }
            Payload::QroostChanged { id } => {
                // The owner's grants for us changed. Acknowledge and let the open
                // window refresh promptly instead of waiting for a manual refresh.
                acknowledge(&mut stream, &mut gate, &id)?;
                crate::qroost::notify_changed();
            }
            _ => return Err(invalid("unexpected payload").into()),
        }
    }
    Ok(())
}

struct FileOffer {
    id: String,
    name: String,
    size: u64,
    sha256: String,
    created_at: i64,
    logical: i64,
    batch_id: Option<String>,
    caption: Option<String>,
    reply_to: Option<String>,
    reply_sender: Option<String>,
    reply_preview: Option<String>,
    mixed_content: Option<crate::protocol::MixedContent>,
}

/// Records the shared bubble for a received image; a failure here never blocks the
/// transfer, because the image itself is still usable on its own.
fn attach_batch(store: &Mutex<Store>, message_id: &str, batch: Option<&str>, caption: Option<&str>,
    mixed_content: Option<&crate::protocol::MixedContent>) -> ChatResult<()> {
    let (Some(batch), Some(caption)) = (batch, caption) else { return Ok(()); };
    let store = store.lock().map_err(|_| invalid("store unavailable"))?;
    if let Some(content) = mixed_content {
        store.attach_mixed_image_batch(message_id, batch, caption, content, unix_now())?;
    } else {
        store.attach_image_batch(message_id, batch, caption, unix_now())?;
    }
    Ok(())
}

fn reject(stream: &mut StreamOwned<ServerConnection, DeadlineStream>, gate: &mut ReadyGate, id: &str, reason: &'static str) -> io::Result<()> {
    let payload = Payload::FileReject { id: id.to_owned(), reason: reason.to_owned() };
    gate.outbound(&payload)?;
    protocol::write_frame(&mut *stream, &payload)
}

/// Notice preview for an incoming file/image offer. Images show their caption
/// (or a generic picture label); other files keep the paperclip + filename.
fn file_notice_preview(name: &str, caption: Option<&str>, mixed_image: bool) -> String {
    if mixed_image || crate::files::is_image(name) {
        if let Some(text) = caption.map(str::trim).filter(|text| !text.is_empty()) {
            return crate::notice::preview(text);
        }
        return crate::notice::preview("📷 图片");
    }
    crate::notice::preview(&format!("📎 {}", name))
}

fn receive_file(stream: &mut StreamOwned<ServerConnection, DeadlineStream>, gate: &mut ReadyGate, store: &Mutex<Store>, peer: &str, offer: FileOffer) -> ChatResult<()> {
    let FileOffer { id, name, size, sha256, created_at, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content } = offer;
    let mixed_image = mixed_content.is_some();
    if mixed_image && !crate::files::is_image(&name) {
        let _ = reject(stream, gate, &id, "invalid");
        return Err(invalid("mixed image has unsupported type").into());
    }
    let skip_prompt = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        let mode = store.file_accept_mode()?;
        // Voice clips are small, name-validated messages (not general files):
        // accept them inline in every mode so playback never waits on a prompt.
        let is_voice = crate::voice::is_voice(&name) && size <= crate::voice::MAX_VOICE_BYTES;
        let skip_prompt = is_voice || (mixed_image && size <= MIXED_IMAGE_AUTO_ACCEPT_MAX) || match mode {
            crate::storage::FileAcceptMode::Auto => true,
            crate::storage::FileAcceptMode::Remember => store.is_file_source_remembered(peer)?,
            crate::storage::FileAcceptMode::Always => false,
        };
        if !skip_prompt {
            match store.file_offer_status(&id)?.as_deref() {
                Some("accepted") => {}
                Some("rejected") => { drop(store); let _ = reject(stream, gate, &id, "declined"); return Err(invalid("declined").into()); }
                _ => {
                    // The sender re-offers on every retry. Notify only on the first
                    // deferral so the recipient gets one alert instead of a flood.
                    let first = store.file_offer_status(&id)?.is_none();
                    store.record_file_offer_request(peer, &id, &name, size, created_at, None)?;
                    drop(store);
                    let _ = reject(stream, gate, &id, "defer");
                    if first {
                        crate::notice::incoming("direct", peer,
                            file_notice_preview(&name, caption.as_deref(), mixed_image));
                    }
                    return Err(invalid("waiting for local confirmation").into());
                }
            }
        }
        skip_prompt
    };
    let paused = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        store.file_transfer(&id)?.is_some_and(|transfer| transfer.status == "paused")
    };
    if paused {
        let _ = reject(stream, gate, &id, "defer");
        return Err(invalid("transfer paused").into());
    }
    let (decision, is_new) = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        let is_new = store.file_transfer(&id)?.is_none();
        let decision = store.receive_file_offer_with_reply(peer, &id, &name, size, &sha256, created_at, logical,
            reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref(), unix_now())?;
        (decision, is_new)
    };
    attach_batch(store, &id, batch_id.as_deref(), caption.as_deref(), mixed_content.as_ref())?;
    let (offset, target, partial) = match decision {
        FileOfferDecision::Untrusted => { let _ = reject(stream, gate, &id, "untrusted"); return Err(invalid("untrusted file offer").into()); }
        FileOfferDecision::Conflict => { let _ = reject(stream, gate, &id, "conflict"); return Err(invalid("file offer conflict").into()); }
        FileOfferDecision::NoSpace => { let _ = reject(stream, gate, &id, "no_space"); return Err(invalid("storage quota reached").into()); }
        FileOfferDecision::Complete => {
            // A completed transfer keeps the path recorded at offer time, so a later
            // receive-directory change never points the check at a missing file.
            let target = store.lock().map_err(|_| invalid("store unavailable"))?
                .file_transfer_target(&id)?.ok_or_else(|| invalid("missing transfer record"))?;
            let partial = target.with_file_name(format!("{id}.part"));
            (size, target, partial)
        }
        FileOfferDecision::Ready { offset, target, partial } => (offset, target, partial),
    };
    if is_new && skip_prompt {
        // Auto-accepted offers (images, voice, auto/remember mode) never hit the
        // deferral branch above, so alert here; retries and resumes are not new.
        crate::notice::incoming("direct", peer,
            file_notice_preview(&name, caption.as_deref(), mixed_image));
    }
    let accept = Payload::FileAccept { id: id.clone(), offset };
    gate.outbound(&accept)?;
    protocol::write_frame(&mut *stream, &accept)?;

    // Consume any chunk frames (a completed transfer only expects the terminator).
    let mut buffer = vec![0u8; CHUNK_SIZE];
    let mut file = if offset == size && target.is_file() {
        None
    } else {
        if let Some(parent) = partial.parent() { fs::create_dir_all(parent)?; }
        let handle = if offset == 0 {
            File::create(&partial)?
        } else {
            let existing = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
            if existing != offset {
                let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_file_transfer(&id, "断点不一致", unix_now());
                return Err(invalid("partial file mismatch").into());
            }
            OpenOptions::new().append(true).open(&partial)?
        };
        Some(handle)
    };
    let mut received = offset;
    let mut reported = offset;
    loop {
        stream.sock.touch_chunk();
        {
            let store = store.lock().map_err(|_| invalid("store unavailable"))?;
            if store.file_transfer(&id)?.is_some_and(|transfer| transfer.status == "paused") {
                return Err(invalid("transfer paused").into());
            }
        }
        let read = read_chunk(&mut *stream, &mut buffer)?;
        if read == 0 { break; }
        if let Some(handle) = file.as_mut() {
            handle.write_all(&buffer[..read])?;
        }
        received += read as u64;
        if received > size { 
            let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_file_transfer(&id, "文件大小超出声明", unix_now());
            return Err(invalid("file larger than offered").into());
        }
        if received - reported >= PROGRESS_STEP {
            reported = received;
            if let Ok(store) = store.lock() { let _ = store.update_file_progress(&id, received, unix_now()); }
        }
    }
    if received != size {
        let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_file_transfer(&id, "连接中断，等待续传", unix_now());
        return Err(invalid("incomplete file").into());
    }
    if let Some(handle) = file.as_ref() { handle.sync_all()?; }
    let verified = if received == offset && offset == size { files::sha256_file(&target) } else { files::sha256_file(&partial) };
    match verified {
        Ok(hash) if hash == sha256 => {}
        _ => {
            files::remove_quietly(&partial);
            let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_file_transfer(&id, "完整性校验失败", unix_now());
            return Err(invalid("file checksum mismatch").into());
        }
    }
    {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        if store.file_transfer(&id)?.is_some_and(|transfer| transfer.error.as_deref() == Some("recalled")) {
            return Err(invalid("file recalled").into());
        }
        if file.is_some() {
            if target.exists() { files::remove_quietly(&target); }
            fs::rename(&partial, &target)?;
        }
        store.complete_file_transfer(&id, unix_now())?;
    }
    let complete = Payload::FileComplete { id };
    gate.outbound(&complete)?;
    protocol::write_frame(&mut *stream, &complete)?;
    Ok(())
}

struct GroupFilePayload {
    id: String,
    group_id: String,
    name: String,
    owner: String,
    members: Vec<String>,
    batch_id: Option<String>,
    caption: Option<String>,
    reply_to: Option<String>,
    reply_sender: Option<String>,
    reply_preview: Option<String>,
    mixed_content: Option<crate::protocol::MixedContent>,
    file_name: String,
    size: u64,
    sha256: String,
    created_at: i64,
    logical: i64,
}

/// Mirrors `receive_file` but records progress in the group transfer table and
/// validates membership through `receive_group_file`.
fn receive_group_file(stream: &mut StreamOwned<ServerConnection, DeadlineStream>, gate: &mut ReadyGate,
    store: &Mutex<Store>, self_id: &str, peer: &str, offer: GroupFilePayload) -> ChatResult<()> {
    let GroupFilePayload { id, group_id, name, owner, members, file_name, size, sha256, created_at, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content } = offer;
    let mixed_image = mixed_content.is_some();
    if mixed_image && !crate::files::is_image(&file_name) {
        let _ = reject(stream, gate, &id, "invalid");
        return Err(invalid("mixed image has unsupported type").into());
    }
    // Never prompt or notify for a group the user has not joined: a pending
    // invitation, or an exited/kicked membership, must stay silent.
    let blocked = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        store.group_invitation_pending(&group_id, self_id)?
            || store.group_membership(&group_id, self_id)? == Some(false)
    };
    if blocked {
        let _ = reject(stream, gate, &id, "untrusted");
        return Err(invalid("not a group member").into());
    }
    let skip_prompt = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        let mode = store.file_accept_mode()?;
        let source = format!("group:{group_id}");
        let skip_prompt = (mixed_image && size <= MIXED_IMAGE_AUTO_ACCEPT_MAX) || match mode {
            crate::storage::FileAcceptMode::Auto => true,
            crate::storage::FileAcceptMode::Remember => store.is_file_source_remembered(&source)?,
            crate::storage::FileAcceptMode::Always => false,
        };
        if !skip_prompt {
            match store.file_offer_status(&id)?.as_deref() {
                Some("accepted") => {}
                Some("rejected") => { drop(store); let _ = reject(stream, gate, &id, "declined"); return Err(invalid("declined").into()); }
                _ => {
                    // Only the first deferral alerts the recipient; retries stay silent.
                    let first = store.file_offer_status(&id)?.is_none();
                    store.record_file_offer_request(peer, &id, &file_name, size, created_at, Some(&group_id))?;
                    drop(store);
                    let _ = reject(stream, gate, &id, "defer");
                    if first {
                        crate::notice::incoming("group", &group_id,
                            file_notice_preview(&file_name, caption.as_deref(), mixed_image));
                    }
                    return Err(invalid("waiting for local confirmation").into());
                }
            }
        }
        skip_prompt
    };
    let paused = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        store.group_file_transfer(&id)?.is_some_and(|transfer| transfer.status == "paused")
    };
    if paused {
        let _ = reject(stream, gate, &id, "defer");
        return Err(invalid("transfer paused").into());
    }
    let (decision, is_new) = {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        let is_new = store.group_file_transfer(&id)?.is_none();
        let decision = store.receive_group_file_with_reply(self_id, peer, &group_id, &name, &owner, &members, &id, &file_name, size, &sha256,
            created_at, logical, reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref(), unix_now())?;
        (decision, is_new)
    };
    attach_batch(store, &id, batch_id.as_deref(), caption.as_deref(), mixed_content.as_ref())?;
    let (offset, target, partial) = match decision {
        GroupFileDecision::NotMember => { let _ = reject(stream, gate, &id, "untrusted"); return Err(invalid("not a group member").into()); }
        GroupFileDecision::Conflict => { let _ = reject(stream, gate, &id, "conflict"); return Err(invalid("group file conflict").into()); }
        GroupFileDecision::NoSpace => { let _ = reject(stream, gate, &id, "no_space"); return Err(invalid("storage quota reached").into()); }
        GroupFileDecision::Complete => {
            let target = store.lock().map_err(|_| invalid("store unavailable"))?
                .file_transfer_target(&id)?.ok_or_else(|| invalid("missing transfer record"))?;
            let partial = target.with_file_name(format!("{id}.part"));
            (size, target, partial)
        }
        GroupFileDecision::Ready { offset, target, partial } => (offset, target, partial),
    };
    if is_new && skip_prompt {
        // Auto-accepted group offers skip the deferral branch, so alert here.
        crate::notice::incoming("group", &group_id,
            file_notice_preview(&file_name, caption.as_deref(), mixed_image));
    }
    let accept = Payload::FileAccept { id: id.clone(), offset };
    gate.outbound(&accept)?;
    protocol::write_frame(&mut *stream, &accept)?;

    let mut buffer = vec![0u8; CHUNK_SIZE];
    let mut file = if offset == size && target.is_file() {
        None
    } else {
        if let Some(parent) = partial.parent() { fs::create_dir_all(parent)?; }
        let handle = if offset == 0 {
            File::create(&partial)?
        } else {
            let existing = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
            if existing != offset {
                let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_group_file_transfer(&id, "断点不一致", unix_now());
                return Err(invalid("partial file mismatch").into());
            }
            OpenOptions::new().append(true).open(&partial)?
        };
        Some(handle)
    };
    let mut received = offset;
    let mut reported = offset;
    loop {
        stream.sock.touch_chunk();
        {
            let store = store.lock().map_err(|_| invalid("store unavailable"))?;
            if store.group_file_transfer(&id)?.is_some_and(|transfer| transfer.status == "paused") {
                return Err(invalid("transfer paused").into());
            }
        }
        let read = read_chunk(&mut *stream, &mut buffer)?;
        if read == 0 { break; }
        if let Some(handle) = file.as_mut() { handle.write_all(&buffer[..read])?; }
        received += read as u64;
        if received > size {
            let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_group_file_transfer(&id, "文件大小超出声明", unix_now());
            return Err(invalid("file larger than offered").into());
        }
        if received - reported >= PROGRESS_STEP {
            reported = received;
            if let Ok(store) = store.lock() { let _ = store.update_group_file_progress(&id, received, unix_now()); }
        }
    }
    if received != size {
        let _ = store.lock().map_err(|_| invalid("store unavailable"))?.pause_group_file_transfer(&id, "连接中断，等待续传", unix_now());
        return Err(invalid("incomplete file").into());
    }
    if let Some(handle) = file.as_ref() { handle.sync_all()?; }
    let verified = if received == offset && offset == size { files::sha256_file(&target) } else { files::sha256_file(&partial) };
    match verified {
        Ok(hash) if hash == sha256 => {}
        _ => {
            files::remove_quietly(&partial);
            let _ = store.lock().map_err(|_| invalid("store unavailable"))?.fail_group_file_transfer(&id, "完整性校验失败", unix_now());
            return Err(invalid("file checksum mismatch").into());
        }
    }
    {
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        if store.group_file_transfer(&id)?.is_some_and(|transfer| transfer.error.as_deref() == Some("recalled")) {
            return Err(invalid("group file recalled").into());
        }
        if file.is_some() {
            if target.exists() { files::remove_quietly(&target); }
            fs::rename(&partial, &target)?;
        }
        store.complete_group_file_transfer(&id, unix_now())?;
    }
    let complete = Payload::FileComplete { id };
    gate.outbound(&complete)?;
    protocol::write_frame(&mut *stream, &complete)?;
    Ok(())
}

/// Sends one queued group file to a single member with the same chunk rules as a direct file.
fn send_group_file(identity: &Identity, store: &Mutex<Store>, member: &str, address: SocketAddr, dispatch: &GroupDispatch) -> ChatResult<()> {
    let message_id = dispatch.message_id.clone();
    let transfer = store.lock().map_err(|_| invalid("store unavailable"))?.group_file_transfer(&message_id)?
        .ok_or_else(|| invalid("group file record missing"))?;
    let source = store.lock().map_err(|_| invalid("store unavailable"))?.group_file_source(&message_id)?
        .ok_or_else(|| invalid("group file source missing"))?;
    let source_path = PathBuf::from(&source);
    let sha256 = dispatch.file_sha256.clone().ok_or_else(|| invalid("file hash missing"))?;
    let size = u64::try_from(transfer.total).map_err(|_| invalid("invalid file size"))?;
    match files::file_size(&source_path) {
        Ok(actual) if actual == size => {}
        _ => {
            if let Ok(store) = store.lock() { let _ = store.fail_group_file_transfer(&message_id, "文件已移动或大小已变化", unix_now()); }
            return Err(invalid("source file changed").into());
        }
    }
    let attempt = (|| -> ChatResult<()> {
        let (mut stream, mut gate) = connect(identity, member, address)?;
        let (batch_id, caption) = store.lock().map_err(|_| invalid("store unavailable"))?
            .image_batch_of(&message_id).ok().flatten()
            .map(|(batch, caption)| (Some(batch), Some(caption))).unwrap_or((None, None));
        let offer = Payload::GroupFileOffer {
            id: message_id.clone(), group_id: dispatch.group_id.clone(), name: dispatch.group_name.clone(),
            owner: dispatch.owner.clone(), members: dispatch.members.clone(),
            file_name: dispatch.file_name.clone().unwrap_or_else(|| "file".into()),
            size, sha256: sha256.clone(), created_at: dispatch.created_at, logical: dispatch.logical,
            mixed_content: store.lock().map_err(|_| invalid("store unavailable"))?.image_mixed_content_of(&message_id)?,
            batch_id, caption,
            reply_to: dispatch.reply_to.clone(), reply_sender: dispatch.reply_sender.clone(), reply_preview: dispatch.reply_preview.clone(),
        };
        gate.outbound(&offer)?;
        {
            let current = store.lock().map_err(|_| invalid("store unavailable"))?;
            if !current.group_delivery_pending(member, &message_id)? { return Err(invalid("group delivery cancelled").into()); }
            protocol::write_frame(&mut stream, &offer)?;
        }
        let reply = protocol::read_frame(&mut stream)?;
        gate.inbound(&reply)?;
        let offset = match reply {
            Payload::FileReject { id, reason } if id == message_id => {
                if reason == "defer" {
                    if let Ok(store) = store.lock() { let _ = store.pause_group_file_transfer(&message_id, "等待对方确认接收", unix_now()); }
                    return Err(invalid("waiting for peer confirmation").into());
                }
                let text = reject_reason_text(&reason);
                // Only this member refused: its delivery stops while the other
                // members still receive the file. The shared transfer goes
                // terminal once the last pending member refuses, so the retry
                // queue stops instead of re-offering the file forever.
                if let Ok(store) = store.lock() { let _ = store.fail_group_delivery(member, &message_id, text, unix_now()); }
                return Err(invalid("group file rejected").into());
            }
            Payload::FileAccept { id, offset } if id == message_id && offset <= size => offset,
            _ => return Err(invalid("invalid file reply").into()),
        };
        let mut file = File::open(&source_path)?;
        if offset > 0 { file.seek(SeekFrom::Start(offset))?; }
        let mut buffer = vec![0u8; CHUNK_SIZE];
        let mut sent = offset;
        let mut reported = offset;
        if let Ok(store) = store.lock() { let _ = store.update_group_file_progress(&message_id, offset, unix_now()); }
        while sent < size {
            let wanted = std::cmp::min(CHUNK_SIZE as u64, size - sent) as usize;
            let read = file.read(&mut buffer[..wanted])?;
            if read == 0 { return Err(invalid("source file ended early").into()); }
            stream.sock.touch_chunk();
            {
                let current = store.lock().map_err(|_| invalid("store unavailable"))?;
                if !current.group_delivery_pending(member, &message_id)? { return Err(invalid("group delivery cancelled").into()); }
                if current.group_file_transfer(&message_id)?.is_some_and(|transfer| transfer.status == "paused") {
                    return Err(invalid("transfer paused").into());
                }
                write_chunk(&mut stream, &buffer[..read])?;
            }
            sent += read as u64;
            if sent - reported >= PROGRESS_STEP {
                reported = sent;
                if let Ok(store) = store.lock() { let _ = store.update_group_file_progress(&message_id, sent, unix_now()); }
            }
        }
        stream.sock.touch_chunk();
        {
            let current = store.lock().map_err(|_| invalid("store unavailable"))?;
            if !current.group_delivery_pending(member, &message_id)? { return Err(invalid("group delivery cancelled").into()); }
            write_chunk(&mut stream, &[])?;
        }
        let reply = protocol::read_frame(&mut stream)?;
        gate.inbound(&reply)?;
        if reply != (Payload::FileComplete { id: message_id.clone() }) { return Err(invalid("file not confirmed").into()); }
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        store.complete_group_file_transfer(&message_id, unix_now())?;
        store.ack_group(member, &message_id)?;
        Ok(())
    })();
    match attempt {
        Ok(()) => Ok(()),
        Err(error) => {
            if let Ok(store) = store.lock() {
                if let Some(transfer) = store.group_file_transfer(&message_id).ok().flatten() {
                    // Keep the defer status set above; see send_file's Err branch.
                    let deferred = transfer.error.as_deref() == Some("等待对方确认接收");
                    if !deferred && transfer.status != "failed" && transfer.status != "paused" {
                        let _ = store.pause_group_file_transfer(&message_id, "连接中断，等待重试", unix_now());
                    }
                }
            }
            Err(error)
        }
    }
}

fn acknowledge(stream: &mut StreamOwned<ServerConnection, DeadlineStream>, gate: &mut ReadyGate, id: &str) -> io::Result<()> {
    let ack = Payload::Ack { id: id.to_owned() };
    gate.outbound(&ack)?;
    protocol::write_frame(&mut *stream, &ack)
}

/// Deliver one queued group message to a single member; only that member's outbox row is cleared.
pub fn send_group_one(identity: &Identity, store: &Mutex<Store>, member: &str, address: SocketAddr, message_id: &str) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let dispatch = store.lock().map_err(|_| invalid("store unavailable"))?.group_dispatch(message_id)?
        .ok_or_else(|| invalid("group message not found"))?;
    if dispatch.kind == "file" { return send_group_file(identity, store, member, address, &dispatch); }
    let bundle = store.lock().map_err(|_| invalid("store unavailable"))?.list_forward_entries(&dispatch.message_id)?;
    let has_preview = bundle.iter().any(|entry| entry.preview.is_some());
    if has_preview && preview_allowed(member) {
        match deliver_group_text(identity, store, member, address, &dispatch, &bundle) {
            Ok(()) => return Ok(()),
            Err(error) => {
                // Same compatibility fallback as direct cards: a peer that
                // rejects thumbnails must still receive the card itself.
                mark_preview_unsupported(member);
                return deliver_group_text(identity, store, member, address, &dispatch, &without_previews(bundle))
                    .map_err(|_| error);
            }
        }
    }
    deliver_group_text(identity, store, member, address, &dispatch, &bundle)
}

fn deliver_group_text(identity: &Identity, store: &Mutex<Store>, member: &str, address: SocketAddr, dispatch: &GroupDispatch, bundle: &[protocol::ForwardEntry]) -> ChatResult<()> {
    let (mut stream, mut gate) = connect(identity, member, address)?;
    let text = if bundle.is_empty() {
        Payload::GroupText {
            id: dispatch.message_id.clone(), group_id: dispatch.group_id.clone(), name: dispatch.group_name.clone(),
            owner: dispatch.owner.clone(), members: dispatch.members.clone(), body: dispatch.body.clone(),
            created_at: dispatch.created_at, logical: dispatch.logical,
            reply_to: dispatch.reply_to.clone(), reply_sender: dispatch.reply_sender.clone(),
            reply_preview: dispatch.reply_preview.clone(), mentions: dispatch.mentions.clone(),
        }
    } else {
        Payload::ForwardGroup {
            id: dispatch.message_id.clone(), bundle_id: dispatch.message_id.clone(), group_id: dispatch.group_id.clone(),
            name: dispatch.group_name.clone(), owner: dispatch.owner.clone(), members: dispatch.members.clone(),
            title: dispatch.body.clone(), entries: bundle.to_vec(), body: dispatch.body.clone(),
            created_at: dispatch.created_at, logical: dispatch.logical,
        }
    };
    gate.outbound(&text)?;
    {
        let current = store.lock().map_err(|_| invalid("store unavailable"))?;
        if !current.group_delivery_pending(member, &dispatch.message_id)? { return Err(invalid("group delivery cancelled").into()); }
        protocol::write_frame(&mut stream, &text)?;
    }
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    if reply != (Payload::Ack { id: dispatch.message_id.clone() }) { return Err(invalid("invalid group acknowledgement").into()); }
    if !store.lock().map_err(|_| invalid("store unavailable"))?.ack_group(member, &dispatch.message_id)? {
        return Err(invalid("group delivery state changed").into());
    }
    Ok(())
}

/// Deliver one invite / roster update / removal / leave notice.
pub fn send_control_one(identity: &Identity, store: &Mutex<Store>, target: &str, address: SocketAddr, task: &crate::storage::GroupControlTask) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let payload = match task.kind.as_str() {
        "invite" | "members" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let name = value.get("name").and_then(|v| v.as_str()).ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let owner = value.get("owner").and_then(|v| v.as_str()).ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let members: Vec<String> = value.get("members").and_then(|v| v.as_array())
                .ok_or_else(|| invalid("invalid control payload"))?
                .iter().filter_map(|v| v.as_str().map(str::to_owned)).collect();
            Payload::GroupUpdate { id: task.id.clone(), group_id: task.group_id.clone(), name, owner, members }
        }
        "transfer" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let name = value.get("name").and_then(|v| v.as_str()).ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let owner = value.get("owner").and_then(|v| v.as_str()).ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let members: Vec<String> = value.get("members").and_then(|v| v.as_array())
                .ok_or_else(|| invalid("invalid control payload"))?
                .iter().filter_map(|v| v.as_str().map(str::to_owned)).collect();
            Payload::GroupTransfer { id: task.id.clone(), group_id: task.group_id.clone(), name, owner, members }
        }
        "dissolve" => Payload::GroupDissolve { id: task.id.clone(), group_id: task.group_id.clone() },
        "notice" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let notice = value.get("notice").and_then(|v| v.as_str())
                .ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            Payload::GroupNotice { id: task.id.clone(), group_id: task.group_id.clone(), notice }
        }
        "role" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let member = value.get("member").and_then(|v| v.as_str())
                .ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let role = value.get("role").and_then(|v| v.as_str())
                .ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            Payload::GroupRole { id: task.id.clone(), group_id: task.group_id.clone(), member, role }
        }
        "history" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let from = value.get("from").and_then(|v| v.as_str())
                .ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let from_name = value.get("from_name").and_then(|v| v.as_str())
                .ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            let synced_at = value.get("synced_at").and_then(|v| v.as_i64())
                .ok_or_else(|| invalid("invalid control payload"))?;
            let truncated = value.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
            let messages: Vec<crate::protocol::HistoryItem> = serde_json::from_value(
                value.get("messages").cloned().ok_or_else(|| invalid("invalid control payload"))?)
                .map_err(|_| invalid("invalid history payload"))?;
            Payload::GroupHistorySync {
                id: task.id.clone(), group_id: task.group_id.clone(), from, from_name,
                synced_at, messages, truncated,
            }
        }
        "recall" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let message_id = value.get("message_id").and_then(|v| v.as_str())
                .ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            match (value.get("created_at").and_then(|v| v.as_i64()), value.get("logical").and_then(|v| v.as_i64())) {
                (Some(created_at), Some(logical)) => Payload::RecallGroupPlaceholder {
                    id: task.id.clone(), group_id: task.group_id.clone(), message_id, created_at, logical,
                },
                (None, None) => Payload::RecallGroup { id: task.id.clone(), group_id: task.group_id.clone(), message_id },
                _ => return Err(invalid("incomplete recall metadata").into()),
            }
        }
        "remove" => Payload::GroupRemove { id: task.id.clone(), group_id: task.group_id.clone() },
        "join" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let name = value.get("name").and_then(|v| v.as_str()).ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            Payload::GroupJoinRequest { id: task.id.clone(), group_id: task.group_id.clone(), name }
        }
        "join_reject" => Payload::GroupJoinReject { id: task.id.clone(), group_id: task.group_id.clone() },
        "leave" => {
            let value: serde_json::Value = serde_json::from_str(&task.payload)?;
            let member = value.get("member").and_then(|v| v.as_str()).ok_or_else(|| invalid("invalid control payload"))?.to_owned();
            Payload::GroupLeave { id: task.id.clone(), group_id: task.group_id.clone(), member }
        }
        _ => return Err(invalid("unknown control kind").into()),
    };
    let (mut stream, mut gate) = connect(identity, target, address)?;
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    // A refused application is a terminal answer, not a transport failure: stop retrying
    // and tell the local UI the owner declined.
    if let Payload::GroupJoinReject { id, group_id } = &reply {
        if *id != task.id || *group_id != task.group_id { return Err(invalid("invalid join rejection").into()); }
        let self_id = identity.fingerprint();
        store.lock().map_err(|_| invalid("store unavailable"))?.reject_out_join_request(&self_id, &task.group_id)?;
        if !store.lock().map_err(|_| invalid("store unavailable"))?.ack_control(&task.id)? {
            return Err(invalid("control state changed").into());
        }
        return Ok(());
    }
    if reply != (Payload::Ack { id: task.id.clone() }) { return Err(invalid("invalid control acknowledgement").into()); }
    if !store.lock().map_err(|_| invalid("store unavailable"))?.ack_control(&task.id)? {
        return Err(invalid("control state changed").into());
    }
    Ok(())
}

/// Sends one queued direct recall notice and marks it delivered on success.
pub fn send_recall_one(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr,
    recall_id: &str, message_id: &str, created_at: Option<i64>, logical: Option<i64>) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let payload = match (created_at, logical) {
        (Some(created_at), Some(logical)) => Payload::RecallDirectPlaceholder {
            id: recall_id.to_owned(), message_id: message_id.to_owned(), created_at, logical,
        },
        (None, None) => Payload::RecallDirect { id: recall_id.to_owned(), message_id: message_id.to_owned() },
        _ => return Err(invalid("incomplete recall metadata").into()),
    };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    if reply != (Payload::Ack { id: recall_id.to_owned() }) { return Err(invalid("invalid recall acknowledgement").into()); }
    if !store.lock().map_err(|_| invalid("store unavailable"))?.ack_recall(recall_id)? {
        return Err(invalid("recall state changed").into());
    }
    Ok(())
}

/// Pull the group avatar from the owner. Members cache the last pulled copy locally,
/// so an offline owner simply leaves the previous image in place.
pub fn fetch_group_avatar(identity: &Identity, owner: &str, address: SocketAddr, group_id: &str) -> ChatResult<Option<Vec<u8>>> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let id = format!("avatar-{}-{}", std::process::id(), group_id);
    let request = Payload::GroupAvatarRequest { id: id.clone(), group_id: group_id.to_owned() };
    let (mut stream, mut gate) = connect(identity, owner, address)?;
    gate.outbound(&request)?;
    protocol::write_frame(&mut stream, &request)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    let encoded = match reply {
        Payload::GroupAvatar { id: echoed, group_id: echoed_group, png } if echoed == id && echoed_group == group_id => png,
        _ => return Err(invalid("invalid avatar reply").into()),
    };
    let ack = Payload::Ack { id };
    gate.outbound(&ack)?;
    protocol::write_frame(&mut stream, &ack)?;
    let bytes = crate::base64::decode(&encoded).ok_or_else(|| invalid("invalid avatar encoding"))?;
    Ok(if bytes.is_empty() { None } else { Some(bytes) })
}

/// Unsupported peers or interrupted transfers leave the existing cache untouched.
pub fn fetch_profile_avatar(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr) -> ChatResult<()> {    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let self_id = identity.fingerprint();
    if !store.lock().map_err(|_| invalid("store unavailable"))?.avatar_authorized(&self_id, peer)? {
        return Err(invalid("avatar access denied").into());
    }
    let id = format!("profile-avatar-{}", std::process::id());
    let request = Payload::ProfileAvatarRequest { id: id.clone() };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&request)?;
    protocol::write_frame(&mut stream, &request)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    let size = match reply {
        Payload::ProfileAvatarResponse { id: echoed, size } if echoed == id => size as usize,
        _ => return Err(invalid("invalid avatar reply").into()),
    };
    let mut png = Vec::with_capacity(size);
    let mut chunk = vec![0u8; CHUNK_SIZE];
    loop {
        let count = read_chunk(&mut stream, &mut chunk)?;
        if count == 0 { break; }
        if png.len() + count > size { return Err(invalid("avatar exceeds declared size").into()); }
        png.extend_from_slice(&chunk[..count]);
    }
    if png.len() != size { return Err(invalid("incomplete avatar").into()); }
    let value = if png.is_empty() { None } else { Some(png.as_slice()) };
    if !store.lock().map_err(|_| invalid("store unavailable"))?.set_peer_avatar(&self_id, peer, value)? {
        return Err(invalid("avatar access revoked").into());
    }
    Ok(())
}

/// Ask each confirmed contact which of its groups match `query`. Best effort: a peer
/// that is offline or answers badly simply contributes nothing.
pub fn search_groups(identity: &Identity, targets: &[(String, SocketAddr)], query: &str)
    -> Vec<(String, crate::protocol::GroupDigest)> {
    let mut hits = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for (index, (peer, address)) in targets.iter().enumerate() {
        if address.port() == 0 || !crate::address::is_unicast(address.ip()) { continue; }
        let id = format!("search-{}-{index}", std::process::id());
        let request = Payload::GroupSearch { id: id.clone(), query: query.to_owned() };
        let groups = (|| -> ChatResult<Vec<crate::protocol::GroupDigest>> {
            let (mut stream, mut gate) = connect(identity, peer, *address)?;
            gate.outbound(&request)?;
            protocol::write_frame(&mut stream, &request)?;
            let reply = protocol::read_frame(&mut stream)?;
            gate.inbound(&reply)?;
            match reply {
                Payload::GroupSearchResult { id: echoed, groups } if echoed == id => {
                    let ack = Payload::Ack { id };
                    gate.outbound(&ack)?;
                    protocol::write_frame(&mut stream, &ack)?;
                    Ok(groups)
                }
                _ => Err(invalid("invalid search reply").into()),
            }
        })();
        if let Ok(groups) = groups {
            for group in groups {
                if seen.insert(group.id.clone()) { hits.push((peer.clone(), group)); }
            }
        }
    }
    hits
}

/// Send one persisted pending message; a lost acknowledgement leaves it retryable.
pub fn send_one(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr, id: &str) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let message = store.lock().map_err(|_| invalid("store unavailable"))?.pending_direct_by_id(peer, id)?
        .ok_or_else(|| invalid("pending message not found"))?;
    if message.kind == "file" { send_file(identity, store, peer, address, &message) } else { send_text(identity, store, peer, address, &message) }
}

/// Deliver one ephemeral shake. No history row is written, so there is nothing
/// to retry when the peer is offline: a missed shake is simply missed.
pub fn send_shake(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    if !store.lock().map_err(|_| invalid("store unavailable"))?.is_verified(peer)? {
        return Err(invalid("unverified chat peer").into());
    }
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let created_at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let payload = Payload::Text {
        id: format!("shake-{created_at}"),
        body: shake::SHAKE_MARKER.to_owned(),
        created_at,
        logical: 1,
        reply_to: None,
        reply_sender: None,
        reply_preview: None,
    };
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let ack = protocol::read_frame(&mut stream)?;
    gate.inbound(&ack)?;
    match ack {
        Payload::Ack { id } if id == format!("shake-{created_at}") => Ok(()),
        _ => Err(invalid("shake not acknowledged").into()),
    }
}

/// Proactively announce the current profile nickname to one contact. Used
/// right after a rename so the peer's contact list updates without waiting
/// for the next message; offline peers simply fail here and catch up via the
/// post-ack announcement on a future delivery.
pub fn announce_profile_now(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let nickname = store.lock().map_err(|_| invalid("store unavailable"))?.get_profile()?.nickname;
    if nickname.trim().is_empty() { return Ok(()); }
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let announce = Payload::ProfileName { name: nickname };
    gate.outbound(&announce)?;
    protocol::write_frame(&mut stream, &announce)?;
    Ok(())
}

/// Send one replicated collaborative-task event to a peer. Uses the same
/// authenticated channel as control messages but carries no chat history row.
pub fn send_task_event(
    identity: &Identity,
    peer: &str,
    address: SocketAddr,
    event_id: &str,
    event_json: &str,
) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) {
        return Err(invalid("invalid address").into());
    }
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let payload = Payload::TaskEvent {
        id: event_id.to_owned(), to: peer.to_owned(), event: event_json.to_owned(),
    };
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    // Wait for the receiver's Ack so a dropped event can be retried.
    let ack = protocol::read_frame(&mut stream)?;
    gate.inbound(&ack)?;
    if ack != (Payload::Ack { id: event_id.to_owned() }) {
        return Err(invalid("task event not acknowledged").into());
    }
    Ok(())
}

/// Send one friend-circle control event to a peer over the authenticated
/// channel. Mirrors `send_task_event`: no chat history row, just an Ack.
pub fn send_moments_event(
    identity: &Identity,
    peer: &str,
    address: SocketAddr,
    event_id: &str,
    event_json: &str,
) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) {
        return Err(invalid("invalid address").into());
    }
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let payload = Payload::MomentsEvent {
        id: event_id.to_owned(),
        to: peer.to_owned(),
        event: event_json.to_owned(),
    };
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let ack = protocol::read_frame(&mut stream)?;
    gate.inbound(&ack)?;
    if ack != (Payload::Ack { id: event_id.to_owned() }) {
        return Err(invalid("moments event not acknowledged").into());
    }
    Ok(())
}

/// Tell a peer that we removed it from our contact list. Mirrors
/// `send_task_event`: best-effort control frame over the authenticated channel,
/// with an Ack so a dropped notice can be retried. The receiver is learned from
/// our client certificate, so the frame carries no self-claimed identity.
pub fn send_contact_removed(
    identity: &Identity,
    peer: &str,
    address: SocketAddr,
    id: &str,
    at: i64,
) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) {
        return Err(invalid("invalid address").into());
    }
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let payload = Payload::ContactRemoved { id: id.to_owned(), at };
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let ack = protocol::read_frame(&mut stream)?;
    gate.inbound(&ack)?;
    if ack != (Payload::Ack { id: id.to_owned() }) {
        return Err(invalid("contact removal not acknowledged").into());
    }
    Ok(())
}

/// Sends an ephemeral typing hint. Best-effort: the caller ignores failures
/// (an offline peer simply sees no hint) and the receiver times the indicator
/// out after a few seconds. `group_id` is empty for a direct chat.
pub fn send_typing(
    identity: &Identity,
    peer: &str,
    address: SocketAddr,
    id: &str,
    group_id: &str,
) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) {
        return Err(invalid("invalid address").into());
    }
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let payload = Payload::Typing { id: id.to_owned(), group_id: group_id.to_owned() };
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let ack = protocol::read_frame(&mut stream)?;
    gate.inbound(&ack)?;
    if ack != (Payload::Ack { id: id.to_owned() }) {
        return Err(invalid("typing not acknowledged").into());
    }
    Ok(())
}

fn connect(identity: &Identity, peer: &str, address: SocketAddr) -> ChatResult<(StreamOwned<ClientConnection, DeadlineStream>, ReadyGate)> {
    let config = Arc::new(tls::client_config(identity, peer.to_owned())?);
    let socket = TcpStream::connect_timeout(&address, Duration::from_secs(5))?;
    let mut socket = DeadlineStream::new(socket)?;
    socket.write_all(CHAT_PREFACE)?;
    let name = ServerName::try_from("qbird.invalid")?.to_owned();
    let mut stream = StreamOwned::new(ClientConnection::new(config, name)?, socket);
    while stream.conn.is_handshaking() { stream.conn.complete_io(&mut stream.sock)?; }
    let gate = exchange_ready(&mut stream)?;
    Ok((stream, gate))
}

fn send_text(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr, message: &DirectMessage) -> ChatResult<()> {
    let bundle = store.lock().map_err(|_| invalid("store unavailable"))?.list_forward_entries(&message.id)?;
    let has_preview = bundle.iter().any(|entry| entry.preview.is_some());
    if has_preview && preview_allowed(peer) {
        match deliver_text(identity, store, peer, address, message, &bundle) {
            Ok(()) => return Ok(()),
            Err(error) => {
                mark_preview_unsupported(peer);
                return deliver_text(identity, store, peer, address, message, &without_previews(bundle))
                    .map_err(|_| error);
            }
        }
    }
    deliver_text(identity, store, peer, address, message, &bundle)
}

fn deliver_text(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr, message: &DirectMessage, bundle: &[protocol::ForwardEntry]) -> ChatResult<()> {
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    let text = if bundle.is_empty() {
        Payload::Text {
            id: message.id.clone(), body: message.body.clone(), created_at: message.created_at, logical: message.logical,
            reply_to: message.reply_to.clone(), reply_sender: message.reply_sender.clone(), reply_preview: message.reply_preview.clone(),
        }
    } else {
        Payload::ForwardDirect {
            id: message.id.clone(), bundle_id: message.id.clone(), title: message.body.clone(),
            entries: bundle.to_vec(), body: message.body.clone(), created_at: message.created_at, logical: message.logical,
        }
    };
    gate.outbound(&text)?;
    {
        let current = store.lock().map_err(|_| invalid("store unavailable"))?;
        if current.pending_direct_by_id(peer, &message.id)?.is_none() { return Err(invalid("delivery cancelled").into()); }
        protocol::write_frame(&mut stream, &text)?;
    }
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    if reply != (Payload::Ack { id: message.id.clone() }) { return Err(invalid("invalid acknowledgement").into()); }
    if !store.lock().map_err(|_| invalid("store unavailable"))?.ack_direct(peer, &message.id)? { return Err(invalid("message state changed").into()); }
    // Best-effort profile-name announcement after the message is safely
    // delivered: receivers refresh the contact name, older peers that cannot
    // parse the frame simply close the already-acknowledged connection.
    let nickname = store.lock().map_err(|_| invalid("store unavailable"))?.get_profile()?.nickname;
    if !nickname.trim().is_empty() {
        let announce = Payload::ProfileName { name: nickname };
        gate.outbound(&announce)?;
        protocol::write_frame(&mut stream, &announce)?;
    }
    Ok(())
}

fn reject_reason_text(reason: &str) -> &'static str {
    match reason {
        "untrusted" => "对方未确认本机身份",
        "conflict" => "对方存在同 ID 的不同内容",
        "too_large" => "文件超出对方限制",
        "no_space" => "对方存储空间不足",
        "defer" => "等待对方确认接收",
        "declined" => "对方拒绝接收文件",
        _ => "对方拒绝了文件",
    }
}

fn send_file(identity: &Identity, store: &Mutex<Store>, peer: &str, address: SocketAddr, message: &DirectMessage) -> ChatResult<()> {
    let transfer = store.lock().map_err(|_| invalid("store unavailable"))?.file_transfer(&message.id)?
        .ok_or_else(|| invalid("file transfer record missing"))?;
    let source = transfer.source_path.clone().ok_or_else(|| invalid("file source missing"))?;
    let source_path = PathBuf::from(&source);
    let sha256 = message.file_sha256.clone().ok_or_else(|| invalid("file hash missing"))?;
    let size = u64::try_from(transfer.total).map_err(|_| invalid("invalid file size"))?;
    let permanent = |reason: &'static str| -> ChatResult<()> {
        if let Ok(store) = store.lock() { let _ = store.fail_file_transfer(&message.id, reason, unix_now()); }
        Err(invalid(reason).into())
    };
    match files::file_size(&source_path) {
        Ok(actual) if actual == size => {}
        _ => return permanent("文件已移动或大小已变化"),
    }
    let attempt = (|| -> ChatResult<()> {
        let (mut stream, mut gate) = connect(identity, peer, address)?;
        let (batch_id, caption) = store.lock().map_err(|_| invalid("store unavailable"))?
            .image_batch_of(&message.id).ok().flatten()
            .map(|(batch, caption)| (Some(batch), Some(caption))).unwrap_or((None, None));
        let offer = Payload::FileOffer {
            id: message.id.clone(), name: message.file_name.clone().unwrap_or_else(|| "file".into()),
            size, sha256: sha256.clone(), created_at: message.created_at, logical: message.logical,
            mixed_content: store.lock().map_err(|_| invalid("store unavailable"))?.image_mixed_content_of(&message.id)?,
            batch_id, caption,
            reply_to: message.reply_to.clone(), reply_sender: message.reply_sender.clone(), reply_preview: message.reply_preview.clone(),
        };
        gate.outbound(&offer)?;
        {
            let current = store.lock().map_err(|_| invalid("store unavailable"))?;
            if current.pending_direct_by_id(peer, &message.id)?.is_none() { return Err(invalid("delivery cancelled").into()); }
            protocol::write_frame(&mut stream, &offer)?;
        }
        let reply = protocol::read_frame(&mut stream)?;
        gate.inbound(&reply)?;
        let offset = match reply {
            Payload::FileReject { id, reason } if id == message.id => {
                if reason == "defer" {
                    if let Ok(store) = store.lock() { let _ = store.pause_file_transfer(&message.id, "等待对方确认接收", unix_now()); }
                    return Err(invalid("waiting for peer confirmation").into());
                }
                let text = reject_reason_text(&reason);
                if let Ok(store) = store.lock() { let _ = store.fail_file_transfer(&message.id, text, unix_now()); }
                return Err(invalid("file rejected").into());
            }
            Payload::FileAccept { id, offset } if id == message.id && offset <= size => offset,
            _ => return Err(invalid("invalid file reply").into()),
        };
        let mut file = File::open(&source_path)?;
        if offset > 0 { file.seek(SeekFrom::Start(offset))?; }
        let mut buffer = vec![0u8; CHUNK_SIZE];
        let mut sent = offset;
        let mut reported = offset;
        if let Ok(store) = store.lock() { let _ = store.update_file_progress(&message.id, offset, unix_now()); }
        while sent < size {
            let wanted = std::cmp::min(CHUNK_SIZE as u64, size - sent) as usize;
            let read = file.read(&mut buffer[..wanted])?;
            if read == 0 { return Err(invalid("source file ended early").into()); }
            stream.sock.touch_chunk();
            {
                let current = store.lock().map_err(|_| invalid("store unavailable"))?;
                if current.pending_direct_by_id(peer, &message.id)?.is_none() { return Err(invalid("delivery cancelled").into()); }
                if current.file_transfer(&message.id)?.is_some_and(|transfer| transfer.status == "paused") {
                    return Err(invalid("transfer paused").into());
                }
                write_chunk(&mut stream, &buffer[..read])?;
            }
            sent += read as u64;
            if sent - reported >= PROGRESS_STEP {
                reported = sent;
                if let Ok(store) = store.lock() { let _ = store.update_file_progress(&message.id, sent, unix_now()); }
            }
        }
        stream.sock.touch_chunk();
        {
            let current = store.lock().map_err(|_| invalid("store unavailable"))?;
            if current.pending_direct_by_id(peer, &message.id)?.is_none() { return Err(invalid("delivery cancelled").into()); }
            write_chunk(&mut stream, &[])?;
        }
        let reply = protocol::read_frame(&mut stream)?;
        gate.inbound(&reply)?;
        if reply != (Payload::FileComplete { id: message.id.clone() }) { return Err(invalid("file not confirmed").into()); }
        let store = store.lock().map_err(|_| invalid("store unavailable"))?;
        store.complete_file_transfer(&message.id, unix_now())?;
        store.ack_direct(peer, &message.id)?;
        Ok(())
    })();
    match attempt {
        Ok(()) => Ok(()),
        Err(error) => {
            // Only transient transport failures stay retryable; permanent ones were already recorded.
            // A deferred offer already stored the meaningful "等待对方确认接收" status above;
            // overwriting it with a generic network error made the sender fall back to
            // "排队中 · 等待连接" even after the recipient had accepted.
            if let Ok(store) = store.lock() {
                if let Some(transfer) = store.file_transfer(&message.id).ok().flatten() {
                    let deferred = transfer.error.as_deref() == Some("等待对方确认接收");
                    if !deferred && transfer.status != "failed" && transfer.status != "paused" {
                        let _ = store.pause_file_transfer(&message.id, "连接中断，等待重试", unix_now());
                    }
                }
            }
            Err(error)
        }
    }
}

// ----- QRoost (experimental shared directories) -----

use crate::protocol::{QroostEntry, QroostShareInfo};
use crate::storage::QroostGrant;

/// Resolves the grant and canonical share root for a requester. `None` when
/// the share is paused/missing or this peer has no grant.
fn qroost_authorized_grant(store: &Mutex<Store>, self_id: &str, share_id: &str, peer: &str)
    -> ChatResult<Option<(QroostGrant, PathBuf)>> {
    let db = store.lock().map_err(|_| invalid("store unavailable"))?;
    let grant = db.qroost_grant_for(self_id, share_id, peer).map_err(|_| invalid("store unavailable"))?;
    let Some(grant) = grant else { return Ok(None); };
    let share = db.qroost_share(share_id).map_err(|_| invalid("store unavailable"))?
        .ok_or_else(|| invalid("share missing"))?;
    drop(db);
    let root = fs::canonicalize(&share.root_path).map_err(|_| invalid("share root unavailable"))?;
    if !root.is_dir() { return Err(invalid("share root not a directory").into()); }
    Ok(Some((grant, root)))
}

/// Maps a validated share-relative path to a real path guaranteed to stay
/// under `root`. Non-existing targets are checked through their nearest
/// existing ancestor so write offers cannot escape through `..` or symlinks.
fn qroost_resolve(root: &Path, rel: &str) -> Option<PathBuf> {
    if !protocol::valid_qroost_path(rel) { return None; }
    if rel.is_empty() { return Some(root.to_path_buf()); }
    let mut path = root.to_path_buf();
    for segment in rel.split('/') { path.push(segment); }
    if path.exists() {
        let canonical = fs::canonicalize(&path).ok()?;
        return canonical.starts_with(root).then_some(canonical);
    }
    let mut ancestor = path.parent()?.to_path_buf();
    loop {
        if ancestor.exists() {
            let canonical = fs::canonicalize(&ancestor).ok()?;
            if !canonical.starts_with(root) { return None; }
            return Some(path);
        }
        ancestor = ancestor.parent()?.to_path_buf();
    }
}

fn qroost_mtime(metadata: &fs::Metadata) -> i64 {
    metadata.modified().ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_secs() as i64).unwrap_or(0)
}

/// Lists one directory of a share; entries never expose absolute paths and
/// internal `.qroost-part` upload scratch files are hidden.
fn qroost_list_dir(root: &Path, dir: &Path, rel: &str) -> io::Result<Vec<QroostEntry>> {
    if !dir.is_dir() { return Err(io::Error::new(io::ErrorKind::NotFound, "not a directory")); }
    let canonical_dir = fs::canonicalize(dir)?;
    if !canonical_dir.starts_with(root) { return Err(io::Error::new(io::ErrorKind::PermissionDenied, "escapes root")); }
    let mut entries = Vec::new();
    for item in fs::read_dir(&canonical_dir)?.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && name.ends_with(".qroost-part") { continue; }
        let Some(safe_name) = files::sanitize_name(&name) else { continue; };
        if safe_name != name { continue; }
        let Ok(metadata) = item.metadata() else { continue; };
        let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if child_rel.len() > 512 { continue; }
        let is_dir = metadata.is_dir();
        let size = if is_dir { 0 } else { metadata.len() };
        if !is_dir && size > protocol::MAX_FILE_BYTES { continue; }
        let sha256 = if is_dir { None } else { files::sha256_file(&item.path()).ok() };
        entries.push(QroostEntry { name, path: child_rel, dir: is_dir, size, mtime: qroost_mtime(&metadata), sha256 });
        if entries.len() >= 4096 { break; }
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

fn qroost_reason_text(reason: &str) -> &'static str {
    match reason {
        "untrusted" | "declined" => "对方未授予写入权限",
        "conflict" => "该文件已被改动，写入被拒绝；请重新拉取后再试",
        "no_space" => "对方存储配额不足",
        "invalid" => "写入内容无效",
        _ => "写入未被接受",
    }
}

/// Fetches the list of shares the peer has granted to this identity.
pub fn qroost_fetch_shares(identity: &Identity, peer: &str, address: SocketAddr)
    -> ChatResult<Vec<QroostShareInfo>> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let id = format!("qroost-list-{}", std::process::id());
    let request = Payload::QroostShares { id: id.clone() };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&request)?;
    protocol::write_frame(&mut stream, &request)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    let shares = match reply {
        Payload::QroostSharesResult { id: echoed, shares } if echoed == id => shares,
        _ => return Err(invalid("invalid qroost reply").into()),
    };
    let ack = Payload::Ack { id };
    gate.outbound(&ack)?;
    protocol::write_frame(&mut stream, &ack)?;
    Ok(shares)
}

/// Lists one relative directory inside a granted share on the peer.
pub fn qroost_browse(identity: &Identity, peer: &str, address: SocketAddr, share_id: &str, path: &str)
    -> ChatResult<Vec<QroostEntry>> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let id = format!("qroost-browse-{}", std::process::id());
    let request = Payload::QroostBrowse { id: id.clone(), share_id: share_id.to_owned(), path: path.to_owned() };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&request)?;
    protocol::write_frame(&mut stream, &request)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    let entries = match reply {
        Payload::QroostListing { id: echoed, share_id: echoed_share, path: echoed_path, entries }
            if echoed == id && echoed_share == share_id && echoed_path == path => entries,
        _ => return Err(invalid("invalid qroost listing").into()),
    };
    let ack = Payload::Ack { id };
    gate.outbound(&ack)?;
    protocol::write_frame(&mut stream, &ack)?;
    Ok(entries)
}

/// Downloads one file from a granted share into `partial` and returns its
/// declared size and sha256 after verification (the caller renames it).
pub fn qroost_download(identity: &Identity, peer: &str, address: SocketAddr, share_id: &str,
    path: &str, partial: &Path) -> ChatResult<(u64, String)> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let id = format!("qroost-read-{}", std::process::id());
    let request = Payload::QroostRead { id: id.clone(), share_id: share_id.to_owned(), path: path.to_owned(), offset: 0 };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&request)?;
    protocol::write_frame(&mut stream, &request)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    let (size, sha256) = match reply {
        Payload::QroostFile { id: echoed, size, sha256 } if echoed == id => (size, sha256),
        _ => return Err(invalid("invalid qroost file reply").into()),
    };
    if size == 0 || size > protocol::MAX_FILE_BYTES { return Err(invalid("file unavailable or denied").into()); }
    let mut file = File::create(partial)?;
    let mut buffer = vec![0u8; CHUNK_SIZE];
    let mut received = 0u64;
    loop {
        stream.sock.touch_chunk();
        let count = read_chunk(&mut stream, &mut buffer)?;
        if count == 0 { break; }
        received += count as u64;
        if received > size { return Err(invalid("share download exceeds declared size").into()); }
        file.write_all(&buffer[..count])?;
    }
    file.sync_all()?;
    drop(file);
    if received != size { return Err(invalid("share download incomplete").into()); }
    let actual = files::sha256_file(partial).map_err(|_| invalid("share download unreadable"))?;
    if actual != sha256 { return Err(invalid("share download checksum mismatch").into()); }
    Ok((size, sha256))
}

/// Owner -> granted peer: the shares visible to `peer` changed; the receiver
/// emits a UI event and refreshes its cached list without a manual click.
pub fn qroost_notify_changed(identity: &Identity, peer: &str, address: SocketAddr) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let id = format!("qroost-changed-{}", unix_now());
    let payload = Payload::QroostChanged { id: id.clone() };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&payload)?;
    protocol::write_frame(&mut stream, &payload)?;
    let ack = protocol::read_frame(&mut stream)?;
    gate.inbound(&ack)?;
    if ack != (Payload::Ack { id }) { return Err(invalid("qroost change not acknowledged").into()); }
    Ok(())
}

/// Uploads one local file into a `readwrite` share on the peer. `base_sha256`
/// is the hash of the file the caller last read; the owner rejects on mismatch.
pub fn qroost_upload(identity: &Identity, peer: &str, address: SocketAddr, share_id: &str,
    path: &str, source: &Path, base_sha256: Option<&str>) -> ChatResult<()> {
    if address.port() == 0 || !crate::address::is_unicast(address.ip()) { return Err(invalid("invalid address").into()); }
    let size = files::file_size(source)?;
    if size == 0 || size > protocol::MAX_FILE_BYTES { return Err(invalid("unsupported file size").into()); }
    let sha256 = files::sha256_file(source)?;
    let id = format!("qroost-write-{}", std::process::id());
    let offer = Payload::QroostWrite {
        id: id.clone(), share_id: share_id.to_owned(), path: path.to_owned(), size,
        sha256, base_sha256: base_sha256.map(str::to_owned),
    };
    let (mut stream, mut gate) = connect(identity, peer, address)?;
    gate.outbound(&offer)?;
    protocol::write_frame(&mut stream, &offer)?;
    let reply = protocol::read_frame(&mut stream)?;
    gate.inbound(&reply)?;
    match reply {
        Payload::QroostWriteAccept { id: echoed } if echoed == id => {}
        Payload::QroostWriteReject { id: echoed, reason } if echoed == id => {
            return Err(invalid(qroost_reason_text(&reason)).into());
        }
        _ => return Err(invalid("invalid qroost write reply").into()),
    }
    let mut file = File::open(source)?;
    let mut buffer = vec![0u8; CHUNK_SIZE];
    let mut sent = 0u64;
    while sent < size {
        let wanted = std::cmp::min(CHUNK_SIZE as u64, size - sent) as usize;
        let read = file.read(&mut buffer[..wanted])?;
        if read == 0 { return Err(invalid("source file ended early").into()); }
        stream.sock.touch_chunk();
        write_chunk(&mut stream, &buffer[..read])?;
        sent += read as u64;
    }
    write_chunk(&mut stream, &[])?;
    let result = protocol::read_frame(&mut stream)?;
    gate.inbound(&result)?;
    match result {
        Payload::QroostWriteResult { id: echoed, ok: true, .. } if echoed == id => Ok(()),
        Payload::QroostWriteResult { id: echoed, ok: false, reason } if echoed == id => {
            Err(invalid(qroost_reason_text(reason.as_deref().unwrap_or("invalid"))).into())
        }
        _ => Err(invalid("invalid qroost write result").into()),
    }
}
