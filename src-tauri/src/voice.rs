//! Voice messages are ordinary direct file messages with a reserved file name.
//!
//! Reusing the file channel keeps the wire protocol, the SQLite `kind` CHECK
//! constraint and every legacy client untouched: an old peer simply sees a
//! `.webm` attachment. New clients recognize the name and render a voice bubble.
//! Only direct chats are supported; group chat has no voice button.

use std::path::Path;

/// Newest accepted marker: `voice-<duration-ms>ms.webm`, e.g. `voice-4200ms.webm`.
const PREFIX: &str = "voice-";
const SUFFIX: &str = "ms.webm";

/// Cap for a single voice clip. Well below the 512 MiB file limit; a 60s opus
/// recording is normally under 1 MiB, so 8 MiB leaves headroom without letting
/// a forged name turn into a large auto-accepted transfer.
pub const MAX_VOICE_BYTES: u64 = 8 * 1024 * 1024;

/// Longest clip the recorder produces. Also enforced by the frontend timer.
pub const MAX_VOICE_MS: u64 = 60_000;

/// Duration encoded in a voice file name. Returns `None` for ordinary files.
pub fn duration_ms(name: &str) -> Option<u64> {
    let stem = name.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    if stem.is_empty() || !stem.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    stem.parse::<u64>().ok().filter(|ms| *ms > 0 && *ms <= MAX_VOICE_MS)
}

/// True for a well-formed voice attachment, checking both the name and the
/// duration range so a crafted `voice-99999999ms.webm` is never treated as voice.
pub fn is_voice(name: &str) -> bool {
    duration_ms(name).is_some()
}

/// Raw bytes of a finished voice attachment. The name must still match the
/// reserved pattern so a renamed PDF or script is never handed to the player.
pub fn read_bytes(path: &Path, name: &str) -> std::io::Result<Option<Vec<u8>>> {
    if !is_voice(name) {
        return Ok(None);
    }
    let size = crate::files::file_size(path)?;
    if size == 0 || size > MAX_VOICE_BYTES {
        return Ok(None);
    }
    std::fs::read(path).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_voice_names() {
        assert_eq!(duration_ms("voice-1ms.webm"), Some(1));
        assert_eq!(duration_ms("voice-4200ms.webm"), Some(4200));
        assert_eq!(duration_ms("voice-60000ms.webm"), Some(MAX_VOICE_MS));
    }

    #[test]
    fn rejects_ordinary_and_forged_names() {
        for name in [
            "voice-0ms.webm",
            "voice-60001ms.webm",
            "voice-12s.webm",
            "voice-abcms.webm",
            "voice--1ms.webm",
            "VOICE-100ms.webm",
            "report.webm",
            "",
        ] {
            assert!(!is_voice(name), "unexpected voice name: {name}");
        }
    }
}
