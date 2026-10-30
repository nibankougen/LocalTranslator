use crate::llm::{client, endpoint, network_error, response_json, Provider, Settings};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::Duration,
};
use tokio::sync::watch;

#[derive(Default)]
pub struct ModelManager {
    pub download: Mutex<Option<watch::Sender<bool>>>,
    process: Mutex<Option<Child>>,
    starting: tokio::sync::Mutex<()>,
}

impl ModelManager {
    pub fn stop_owned_server(&self) {
        if let Ok(mut slot) = self.process.lock() {
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

pub fn require_ollama(settings: &Settings) -> Result<(), String> {
    if !matches!(settings.provider, Provider::Ollama) {
        return Err("モデル管理はOllama接続で利用できます。".into());
    }
    endpoint(settings, "api/tags")?;
    Ok(())
}

fn model_name(settings: &Settings) -> Result<&str, String> {
    require_ollama(settings)?;
    let name = settings.model.trim();
    if name.is_empty()
        || name.len() > 256
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(c))
    {
        return Err("有効なモデル名を入力してください（例: qwen3:4b）。".into());
    }
    Ok(name)
}

pub async fn start_server(settings: &Settings, manager: &ModelManager) -> Result<(), String> {
    require_ollama(settings)?;
    let _starting = manager.starting.lock().await;
    let url = endpoint(settings, "api/tags")?;
    if url.scheme() != "http" || url.path() != "/api/tags" {
        return Err("サーバー起動には http://127.0.0.1:ポート の形式を指定してください。".into());
    }
    let http = client(settings)?;
    if let Ok(response) = http
        .get(url.clone())
        .timeout(Duration::from_secs(2))
        .send()
        .await
    {
        response_json(response).await?;
        return Ok(());
    }
    {
        let mut slot = manager
            .process
            .lock()
            .map_err(|_| "プロセスの状態を取得できません。")?;
        if let Some(child) = slot.as_mut() {
            if child
                .try_wait()
                .map_err(|_| "プロセスを確認できません。")?
                .is_none()
            {
                return Err(
                    "起動済みのサーバーに接続できません。接続先URLを確認してください。".into(),
                );
            }
        }
        let executable = find_ollama().ok_or("Ollama本体が見つかりません。ollama.comからインストールし、このアプリを再起動してください。")?;
        let mut command = Command::new(executable);
        command
            .arg("serve")
            .env("OLLAMA_HOST", url.origin().ascii_serialization())
            .env("OLLAMA_NO_CLOUD", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        *slot = Some(
            command
                .spawn()
                .map_err(|e| format!("Ollamaを起動できません: {e}"))?,
        );
    }
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if let Ok(response) = http
            .get(url.clone())
            .timeout(Duration::from_secs(1))
            .send()
            .await
        {
            if response_json(response).await.is_ok() {
                return Ok(());
            }
        }
    }
    manager.stop_owned_server();
    Err("Ollamaの起動を確認できませんでした。ポートの使用状況を確認してください。".into())
}

fn find_ollama() -> Option<std::path::PathBuf> {
    let filename = if cfg!(windows) {
        "ollama.exe"
    } else {
        "ollama"
    };
    let mut paths = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        paths.push(
            std::path::PathBuf::from(local)
                .join("Programs/Ollama")
                .join(filename),
        );
    }
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(
            std::env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(filename)),
        );
    }
    paths.into_iter().find(|p| p.is_file())
}

#[derive(Clone, Deserialize, Serialize, Debug)]
pub struct PullProgress {
    pub status: String,
    pub digest: Option<String>,
    pub total: Option<u64>,
    pub completed: Option<u64>,
}

// NDJSON chunks can split in the middle of a UTF-8 character or contain several records.
#[derive(Default)]
struct PullDecoder {
    buffer: Vec<u8>,
    success: bool,
}
impl PullDecoder {
    fn record(&mut self, line: &[u8], emit: &mut impl FnMut(PullProgress)) -> Result<(), String> {
        if line.iter().all(u8::is_ascii_whitespace) {
            return Ok(());
        }
        let value: serde_json::Value =
            serde_json::from_slice(line).map_err(|_| "ダウンロードの応答形式が不正です。")?;
        if let Some(error) = value["error"].as_str() {
            return Err(format!("ダウンロード失敗: {error}"));
        }
        let progress: PullProgress =
            serde_json::from_value(value).map_err(|_| "ダウンロードの進捗を読み取れません。")?;
        self.success |= progress.status == "success";
        emit(progress);
        Ok(())
    }
    fn push(&mut self, chunk: &[u8], emit: &mut impl FnMut(PullProgress)) -> Result<(), String> {
        self.buffer.extend_from_slice(chunk);
        while let Some(end) = self.buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<_> = self.buffer.drain(..=end).collect();
            self.record(&line, emit)?;
        }
        if self.buffer.len() > 1024 * 1024 {
            return Err("ダウンロードの応答が大きすぎます。".into());
        }
        Ok(())
    }
    fn finish(&mut self, emit: &mut impl FnMut(PullProgress)) -> Result<(), String> {
        let tail = std::mem::take(&mut self.buffer);
        self.record(&tail, emit)?;
        if !self.success {
            return Err("ダウンロードが完了する前に接続が切れました。再試行してください。".into());
        }
        Ok(())
    }
}

pub async fn pull(settings: &Settings, mut emit: impl FnMut(PullProgress)) -> Result<(), String> {
    let name = model_name(settings)?;
    let mut response = client(settings)?
        .post(endpoint(settings, "api/pull")?)
        .timeout(Duration::from_secs(24 * 60 * 60))
        .json(&json!({"model": name, "stream": true}))
        .send()
        .await
        .map_err(network_error)?;
    if !response.status().is_success() {
        return response_json(response).await.map(|_| ());
    }
    let mut decoder = PullDecoder::default();
    while let Some(chunk) = tokio::time::timeout(Duration::from_secs(120), response.chunk())
        .await
        .map_err(|_| "ダウンロードの応答が停止しました。再試行してください。")?
        .map_err(network_error)?
    {
        decoder.push(&chunk, &mut emit)?;
    }
    decoder.finish(&mut emit)
}

pub async fn set_loaded(settings: &Settings, loaded: bool) -> Result<(), String> {
    let name = model_name(settings)?;
    let response = client(settings)?
        .post(endpoint(settings, "api/generate")?)
        .json(&json!({"model": name, "stream": false, "keep_alive": if loaded { -1 } else { 0 }}))
        .send()
        .await
        .map_err(network_error)?;
    let body = response_json(response).await?;
    if let Some(error) = body["error"].as_str() {
        return Err(error.to_string());
    }
    if body["done"] != true {
        return Err("モデル操作の完了を確認できませんでした。".into());
    }
    Ok(())
}

pub async fn running(settings: &Settings) -> Result<Vec<String>, String> {
    require_ollama(settings)?;
    let response = client(settings)?
        .get(endpoint(settings, "api/ps")?)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(network_error)?;
    let body = response_json(response).await?;
    let models = body["models"]
        .as_array()
        .ok_or("実行中モデルの応答形式が不正です。")?;
    Ok(models
        .iter()
        .filter_map(|m| m["name"].as_str().map(str::to_owned))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mock_server(body: &'static str) -> (Settings, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let settings = Settings {
            provider: Provider::Ollama,
            base_url: format!("http://{}", listener.local_addr().unwrap()),
            model: "example:4b".into(),
            timeout_seconds: 10,
        };
        let server = std::thread::spawn(move || {
            let start = std::time::Instant::now();
            let mut stream = loop {
                if let Ok((stream, _)) = listener.accept() {
                    break stream;
                }
                assert!(
                    start.elapsed() < Duration::from_secs(15),
                    "mock connection timed out"
                );
                std::thread::sleep(Duration::from_millis(10));
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            loop {
                let mut chunk = [0; 4096];
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
                if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]).to_lowercase();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap_or("0")
                        .parse()
                        .unwrap();
                    if request.len() >= end + 4 + length {
                        break;
                    }
                }
            }
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            String::from_utf8(request).unwrap()
        });
        (settings, server)
    }

    #[tokio::test]
    async fn download_uses_streaming_api_and_requires_success() {
        let (settings, server) = mock_server(
            "{\"status\":\"pulling\",\"total\":100,\"completed\":100}\n{\"status\":\"success\"}\n",
        );
        let mut events = Vec::new();
        pull(&settings, |event| events.push(event)).await.unwrap();
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /api/pull "));
        let body: serde_json::Value =
            serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["model"], "example:4b");
        assert_eq!(body["stream"], true);
        assert_eq!(events.last().unwrap().status, "success");
        let (settings, server) = mock_server("{\"status\":\"pulling\"}\n");
        assert!(pull(&settings, |_| {}).await.is_err());
        server.join().unwrap();
    }

    #[tokio::test]
    async fn load_and_unload_send_correct_keep_alive() {
        for loaded in [true, false] {
            let (settings, server) = mock_server(r#"{"done":true}"#);
            set_loaded(&settings, loaded).await.unwrap();
            let request = server.join().unwrap();
            assert!(request.starts_with("POST /api/generate "));
            let body: serde_json::Value =
                serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
            assert_eq!(body["keep_alive"], if loaded { -1 } else { 0 });
            assert_eq!(body["model"], "example:4b");
            assert!(body.get("prompt").is_none());
        }
    }

    #[tokio::test]
    async fn running_list_is_read_from_server() {
        let (settings, server) = mock_server(r#"{"models":[{"name":"example:4b"}]}"#);
        assert_eq!(running(&settings).await.unwrap(), vec!["example:4b"]);
        assert!(server.join().unwrap().starts_with("GET /api/ps "));
    }
    #[test]
    fn progress_accepts_split_unicode_and_multiple_records() {
        let data =
            "{\"status\":\"取得中\",\"total\":100,\"completed\":40}\n{\"status\":\"success\"}";
        let mut decoder = PullDecoder::default();
        let mut events = Vec::new();
        for byte in data.as_bytes() {
            decoder.push(&[*byte], &mut |p| events.push(p)).unwrap();
        }
        decoder.finish(&mut |p| events.push(p)).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].completed, Some(40));
        assert_eq!(events[0].status, "取得中");
    }
    #[test]
    fn failed_or_incomplete_download_never_succeeds() {
        let mut decoder = PullDecoder::default();
        assert!(decoder
            .push(b"{\"error\":\"model not found\"}\n", &mut |_| {})
            .unwrap_err()
            .contains("model not found"));
        assert!(PullDecoder::default().finish(&mut |_| {}).is_err());
        assert!(PullDecoder::default()
            .push(b"broken\n", &mut |_| {})
            .is_err());
    }
    #[tokio::test]
    async fn unsupported_provider_rejected_before_network_access() {
        let settings = Settings {
            provider: Provider::OpenaiCompatible,
            base_url: "http://127.0.0.1:1".into(),
            model: "test".into(),
            timeout_seconds: 30,
        };
        assert!(pull(&settings, |_| {})
            .await
            .unwrap_err()
            .contains("Ollama"));
        assert!(set_loaded(&settings, true)
            .await
            .unwrap_err()
            .contains("Ollama"));
    }
}
