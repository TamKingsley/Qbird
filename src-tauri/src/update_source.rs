//! Read-only update-source helper for CNB.
//!
//! The CNB releases endpoint returns JSON only when asked with
//! `Accept: application/json` and does not send CORS headers, so the WebView
//! cannot call it directly. This command fetches the same public list with the
//! Windows system HTTP stack (WinHTTP) and hands the raw JSON to the frontend,
//! which parses and normalises it next to the GitHub parser.
//!
//! Only a fixed URL is requested: no caller-supplied host, path or headers.

const CNB_RELEASES_URL: &str = "https://cnb.cool/TamKingsley/Qbird/-/releases?page=1&page_size=10";
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const TIMEOUT_MS: i32 = 8_000;

/// Returns the CNB releases JSON array as text. Called only from the explicit
/// "Check for updates" button, never on startup.
#[tauri::command]
pub async fn v1_fetch_cnb_releases() -> Result<String, String> {
    match tauri::async_runtime::spawn_blocking(fetch_blocking).await {
        Ok(result) => result,
        Err(_) => Err("CNB 请求失败".to_owned()),
    }
}

#[cfg(target_os = "windows")]
fn fetch_blocking() -> Result<String, String> {
    winhttp::get(CNB_RELEASES_URL)
}

#[cfg(not(target_os = "windows"))]
fn fetch_blocking() -> Result<String, String> {
    Err("CNB 更新源当前仅支持 Windows".to_owned())
}

#[cfg(target_os = "windows")]
mod winhttp {
    use std::ffi::c_void;
    use std::ptr;
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Networking::WinHttp::*;

    use super::{MAX_BODY_BYTES, TIMEOUT_MS};

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn last_error(stage: &str) -> String {
        let code = unsafe { GetLastError() };
        format!("CNB {stage} failed (WinHTTP error {code})")
    }

    /// Splits `https://host/path?query` into host and path+query. The URL is a
    /// compile-time constant, so a malformed value is a programming error.
    fn split_url(url: &str) -> Result<(&str, &str), String> {
        let rest = url.strip_prefix("https://").ok_or_else(|| "CNB URL 无效".to_owned())?;
        match rest.find('/') {
            Some(index) => Ok((&rest[..index], &rest[index..])),
            None => Ok((rest, "/")),
        }
    }

    pub fn get(url: &str) -> Result<String, String> {
        let (host, path) = split_url(url)?;
        let host_w = wide(host);
        let path_w = wide(path);
        let verb_w = wide("GET");
        let agent_w = wide("Qbird");
        let headers = "Accept: application/json\r\n";
        let headers_w = wide(headers);

        unsafe {
            let session = {
                let handle = WinHttpOpen(
                    agent_w.as_ptr(),
                    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                    ptr::null(),
                    ptr::null(),
                    0,
                );
                if handle.is_null() {
                    WinHttpOpen(agent_w.as_ptr(), WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, ptr::null(), ptr::null(), 0)
                } else {
                    handle
                }
            };
            if session.is_null() {
                return Err(last_error("open"));
            }

            let result = (|| -> Result<String, String> {
                if WinHttpSetTimeouts(session, TIMEOUT_MS, TIMEOUT_MS, TIMEOUT_MS, TIMEOUT_MS) == 0 {
                    return Err(last_error("timeouts"));
                }
                let connect = WinHttpConnect(session, host_w.as_ptr(), 443, 0);
                if connect.is_null() {
                    return Err(last_error("connect"));
                }
                let result = (|| -> Result<String, String> {
                    let request = WinHttpOpenRequest(
                        connect,
                        verb_w.as_ptr(),
                        path_w.as_ptr(),
                        ptr::null(),
                        ptr::null(),
                        ptr::null(),
                        WINHTTP_FLAG_SECURE,
                    );
                    if request.is_null() {
                        return Err(last_error("open request"));
                    }
                    let result = (|| -> Result<String, String> {
                        if WinHttpAddRequestHeaders(
                            request,
                            headers_w.as_ptr(),
                            headers.len() as u32,
                            WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
                        ) == 0
                        {
                            return Err(last_error("headers"));
                        }
                        if WinHttpSendRequest(request, ptr::null(), 0, ptr::null(), 0, 0, 0) == 0 {
                            return Err(last_error("send"));
                        }
                        if WinHttpReceiveResponse(request, ptr::null_mut()) == 0 {
                            return Err(last_error("receive"));
                        }

                        let mut status: u32 = 0;
                        let mut status_len = std::mem::size_of::<u32>() as u32;
                        if WinHttpQueryHeaders(
                            request,
                            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                            ptr::null(),
                            &mut status as *mut u32 as *mut c_void,
                            &mut status_len,
                            ptr::null_mut(),
                        ) == 0
                        {
                            return Err(last_error("status"));
                        }
                        if status != 200 {
                            return Err(format!("CNB HTTP {status}"));
                        }

                        let mut body = Vec::new();
                        let mut buffer = [0u8; 8192];
                        loop {
                            let mut read: u32 = 0;
                            if WinHttpReadData(
                                request,
                                buffer.as_mut_ptr() as *mut c_void,
                                buffer.len() as u32,
                                &mut read,
                            ) == 0
                            {
                                return Err(last_error("read"));
                            }
                            if read == 0 {
                                break;
                            }
                            if body.len() + read as usize > MAX_BODY_BYTES {
                                return Err("CNB 响应过大".to_owned());
                            }
                            body.extend_from_slice(&buffer[..read as usize]);
                        }
                        String::from_utf8(body).map_err(|_| "CNB 响应不是有效的 UTF-8".to_owned())
                    })();
                    WinHttpCloseHandle(request);
                    result
                })();
                WinHttpCloseHandle(connect);
                result
            })();
            WinHttpCloseHandle(session);
            result
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn url_is_fixed_to_the_public_cnb_releases_endpoint() {
        assert!(super::CNB_RELEASES_URL.starts_with("https://cnb.cool/TamKingsley/Qbird/-/releases?"));
        assert!(super::CNB_RELEASES_URL.ends_with("page=1&page_size=10"));
    }

    #[test]
    #[ignore = "requires network access to cnb.cool"]
    fn fetches_public_cnb_releases_as_json() {
        let body = super::fetch_blocking().expect("CNB request should succeed");
        let parsed: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
        assert!(parsed.as_array().is_some_and(|list| !list.is_empty()));
    }
}
