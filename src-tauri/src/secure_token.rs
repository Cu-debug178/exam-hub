use storage::Request;

#[tauri::command]
pub async fn secure_token_get(app: tauri::AppHandle) -> Result<Option<String>, String> {
    run(app, Request::Get).await
}

#[tauri::command]
pub async fn secure_token_set(app: tauri::AppHandle, token: String) -> Result<(), String> {
    run(app, Request::Set(token)).await.map(|_| ())
}

#[tauri::command]
pub async fn secure_token_delete(app: tauri::AppHandle) -> Result<(), String> {
    run(app, Request::Delete).await.map(|_| ())
}

async fn run(app: tauri::AppHandle, request: Request) -> Result<Option<String>, String> {
    // 系统凭据库可能等待解锁或 D-Bus 响应，锁和 I/O 都留在阻塞线程。
    // 同机多种调试壳分别存储，正式包沿用原有服务名以兼容已有登录态。
    let mut service = app.config().identifier.clone();
    if cfg!(debug_assertions) {
        service.push_str(".debug");
    }
    tauri::async_runtime::spawn_blocking(move || platform::apply(&service, request))
        .await
        .map_err(|_| "设备令牌安全存储任务失败".to_owned())?
}

#[cfg(any(
    target_os = "android",
    target_os = "linux",
    target_os = "macos",
    target_os = "windows"
))]
mod platform {
    use std::sync::Mutex;

    use keyring_core::{Entry, Error};

    use super::storage::{apply_with, Credential, CredentialError, Request};

    const ACCOUNT: &str = "device-token";

    // 同一系统条目的并发读写没有顺序保证，初始化和后续操作共用这把锁。
    static ENTRY: Mutex<Option<Entry>> = Mutex::new(None);

    pub(super) fn apply(service: &str, request: Request) -> Result<Option<String>, String> {
        let mut entry = ENTRY.lock().map_err(|_| "设备令牌安全存储锁不可用")?;
        apply_with(&mut *entry, request, || {
            // 底层错误可能携带凭据字节，跨 IPC 只回传固定文案。
            open_entry(service).map_err(|_| "设备令牌安全存储初始化失败")
        })
    }

    fn open_entry(service: &str) -> keyring_core::Result<Entry> {
        // 首次 IPC 时 Tauri Android 已发布 NDK Context，无需再次注册。
        #[cfg(target_os = "android")]
        let store = android_native_keyring_store::Store::new()?;
        #[cfg(target_os = "linux")]
        let store = zbus_secret_service_keyring_store::Store::new()?;
        #[cfg(target_os = "macos")]
        let store = apple_native_keyring_store::keychain::Store::new()?;
        #[cfg(target_os = "windows")]
        let store = windows_native_keyring_store::Store::new()?;

        keyring_core::set_default_store(store);
        Entry::new(service, ACCOUNT)
    }

    #[cfg(all(test, target_os = "windows"))]
    #[test]
    fn windows_credential_roundtrip() {
        // 使用单独的测试条目，关闭后重新创建句柄，避免只测到内存缓存。
        let store = windows_native_keyring_store::Store::new().unwrap();
        keyring_core::set_default_store(store);
        let name = format!(
            "ci.us.zhoushoutong.examhub.debug.test.{}",
            std::process::id()
        );
        let entry = Entry::new(&name, ACCOUNT).unwrap();
        assert!(matches!(entry.get_password(), Err(Error::NoEntry)));
        entry.set_password("examhub-test-only").unwrap();
        let reopened = Entry::new(&name, ACCOUNT).unwrap();
        let value = reopened.get_password();
        entry.delete_credential().unwrap();
        assert_eq!(value.unwrap(), "examhub-test-only");
        assert!(matches!(reopened.get_password(), Err(Error::NoEntry)));
    }

    impl From<Error> for CredentialError {
        fn from(error: Error) -> Self {
            match error {
                Error::NoEntry => Self::Missing,
                _ => Self::Unavailable,
            }
        }
    }

    impl Credential for Entry {
        fn read(&self) -> Result<String, CredentialError> {
            self.get_password().map_err(Into::into)
        }

        fn write(&mut self, token: &str) -> Result<(), CredentialError> {
            self.set_password(token).map_err(Into::into)
        }

        fn delete(&mut self) -> Result<(), CredentialError> {
            self.delete_credential().map_err(Into::into)
        }
    }
}

#[cfg(not(any(
    target_os = "android",
    target_os = "linux",
    target_os = "macos",
    target_os = "windows"
)))]
mod platform {
    use super::Request;

    pub(super) fn apply(_service: &str, request: Request) -> Result<Option<String>, String> {
        request.validate()?;
        Err("当前平台不支持设备令牌安全存储".to_owned())
    }
}

mod storage {
    pub(super) enum Request {
        Get,
        Set(String),
        Delete,
    }

    impl Request {
        pub(super) fn validate(&self) -> Result<(), &'static str> {
            if let Self::Set(token) = self {
                if !(16..=512).contains(&token.len())
                    || !token.bytes().all(|b| b.is_ascii_graphic())
                {
                    return Err("设备令牌格式无效");
                }
            }
            Ok(())
        }
    }

    #[derive(Debug)]
    pub(super) enum CredentialError {
        Missing,
        Unavailable,
    }

    pub(super) trait Credential {
        fn read(&self) -> Result<String, CredentialError>;
        fn write(&mut self, token: &str) -> Result<(), CredentialError>;
        fn delete(&mut self) -> Result<(), CredentialError>;
    }

    pub(super) fn apply_with<C: Credential>(
        cached: &mut Option<C>,
        request: Request,
        open: impl FnOnce() -> Result<C, &'static str>,
    ) -> Result<Option<String>, String> {
        request.validate()?;
        // Linux 凭据守护进程可能稍后才就绪，初始化失败时保留 None。
        let entry = match cached {
            Some(entry) => entry,
            None => cached.insert(open()?),
        };
        match request {
            Request::Get => match entry.read() {
                Ok(token) => Ok(Some(token)),
                Err(CredentialError::Missing) => Ok(None),
                Err(CredentialError::Unavailable) => Err("无法从系统安全存储读取设备令牌".into()),
            },
            Request::Set(token) => entry
                .write(&token)
                .map(|()| None)
                .map_err(|_| "无法将设备令牌保存到系统安全存储".into()),
            Request::Delete => match entry.delete() {
                Ok(()) | Err(CredentialError::Missing) => Ok(None),
                Err(CredentialError::Unavailable) => Err("无法从系统安全存储删除设备令牌".into()),
            },
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const FIRST: &str = "test-token-first";
        const SECOND: &str = "test-token-second";

        #[derive(Default)]
        struct Fake {
            value: Option<String>,
            writes: usize,
            unavailable: bool,
        }

        impl Credential for Fake {
            fn read(&self) -> Result<String, CredentialError> {
                if self.unavailable {
                    return Err(CredentialError::Unavailable);
                }
                self.value.clone().ok_or(CredentialError::Missing)
            }

            fn write(&mut self, token: &str) -> Result<(), CredentialError> {
                if self.unavailable {
                    return Err(CredentialError::Unavailable);
                }
                self.writes += 1;
                self.value = Some(token.to_owned());
                Ok(())
            }

            fn delete(&mut self) -> Result<(), CredentialError> {
                if self.unavailable {
                    return Err(CredentialError::Unavailable);
                }
                self.value
                    .take()
                    .map(|_| ())
                    .ok_or(CredentialError::Missing)
            }
        }

        fn apply(cached: &mut Option<Fake>, request: Request) -> Result<Option<String>, String> {
            apply_with(cached, request, || Ok(Fake::default()))
        }

        #[test]
        fn round_trip_and_overwrite() {
            let mut cached = None;
            for token in [FIRST, SECOND] {
                assert_eq!(apply(&mut cached, Request::Set(token.into())), Ok(None));
                assert_eq!(apply(&mut cached, Request::Get), Ok(Some(token.into())));
            }
        }

        #[test]
        fn missing_get_and_idempotent_delete() {
            let mut cached = None;
            assert_eq!(apply(&mut cached, Request::Get), Ok(None));
            assert_eq!(apply(&mut cached, Request::Set(FIRST.into())), Ok(None));
            assert_eq!(apply(&mut cached, Request::Delete), Ok(None));
            assert_eq!(apply(&mut cached, Request::Get), Ok(None));
            assert_eq!(apply(&mut cached, Request::Delete), Ok(None));
        }

        #[test]
        fn invalid_token_neither_opens_nor_writes() {
            let invalid = [
                String::new(),
                "a".repeat(15),
                "a".repeat(513),
                format!("{FIRST} "),
                format!("{FIRST}\t"),
                format!("{FIRST}\0"),
                format!("{FIRST}\u{7f}"),
                format!("{FIRST}中"),
            ];
            let mut cached = None;
            for token in &invalid {
                assert!(apply(&mut cached, Request::Set(token.clone())).is_err());
            }
            assert!(cached.is_none());

            let longest = "!".repeat(512);
            assert_eq!(apply(&mut cached, Request::Set(longest.clone())), Ok(None));
            for token in invalid {
                assert!(apply(&mut cached, Request::Set(token)).is_err());
            }
            assert_eq!(apply(&mut cached, Request::Get), Ok(Some(longest)));
            assert_eq!(cached.unwrap().writes, 1);
        }

        #[test]
        fn retries_failed_initialization_and_caches_success() {
            let mut cached = None;
            assert!(apply_with(&mut cached, Request::Get, || Err("not ready")).is_err());
            assert!(cached.is_none());
            assert_eq!(apply(&mut cached, Request::Set(FIRST.into())), Ok(None));
            assert_eq!(
                apply_with(&mut cached, Request::Get, || panic!("store already opened")),
                Ok(Some(FIRST.into()))
            );
        }

        #[test]
        fn store_errors_are_not_treated_as_missing_credentials() {
            let mut cached = Some(Fake {
                unavailable: true,
                ..Fake::default()
            });
            for request in [Request::Get, Request::Set(FIRST.into()), Request::Delete] {
                let error = apply(&mut cached, request).unwrap_err();
                assert!(!error.contains(FIRST));
            }
        }
    }
}
