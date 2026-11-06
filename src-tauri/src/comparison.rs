use crate::{
    llm::{self, Settings, TargetLanguage},
    models,
};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trial {
    translation: llm::MeasuredTranslation,
    memory_bytes: Option<u64>,
    vram_bytes: Option<u64>,
    warning: Option<String>,
}

async fn snapshot(settings: &Settings) -> Result<Value, String> {
    let response = llm::client(settings)?
        .get(llm::endpoint(settings, "api/ps")?)
        .send()
        .await
        .map_err(llm::network_error)?;
    let body = llm::response_json(response).await?;
    if !body["models"].is_array() {
        return Err("メモリー情報の形式が不正です。".into());
    }
    Ok(body)
}

fn memory(body: &Value, name: &str) -> (Option<u64>, Option<u64>) {
    let item = body["models"].as_array().and_then(|items| {
        items
            .iter()
            .find(|m| m["name"].as_str() == Some(name) || m["model"].as_str() == Some(name))
    });
    item.map(|m| (m["size"].as_u64(), m["size_vram"].as_u64()))
        .unwrap_or((None, None))
}

pub async fn run(settings: &Settings, text: &str, target: TargetLanguage) -> Result<Trial, String> {
    models::require_ollama(settings)?;
    if !llm::PLAMO_MODELS.contains(&settings.model.as_str()) {
        return Err("比較対象は公式PLaMo 0.8B / 2B Q4_K_Mです。".into());
    }
    let available = llm::list_models(settings).await?;
    for name in llm::PLAMO_MODELS {
        if !available.iter().any(|m| m == name) {
            return Err(format!(
                "先にモデル管理から {name} をダウンロードしてください。"
            ));
        }
    }
    for name in llm::PLAMO_MODELS {
        let selected = Settings {
            provider: settings.provider,
            base_url: settings.base_url.clone(),
            model: name.into(),
            timeout_seconds: settings.timeout_seconds,
        };
        models::set_loaded(&selected, false).await?;
    }
    // Do not report a cold trial until unloading has actually completed.
    let mut empty = false;
    for _ in 0..20 {
        let state = snapshot(settings).await?;
        if state["models"].as_array().unwrap().is_empty() {
            empty = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    if !empty {
        return Err("他のモデルが実行中です。メモリーから解放し、他アプリのOllama利用を止めて再実行してください。".into());
    }
    let outcome = async {
        let translation = llm::translate_measured(settings, text, target).await?;
        let (memory_bytes, vram_bytes, warning) = match snapshot(settings).await {
            Ok(body) => {
                let (total, vram) = memory(&body, &settings.model);
                let warning = if total.is_none() || vram.is_none() {
                    Some("モデルのメモリー情報を取得できませんでした。".into())
                } else if body["models"].as_array().unwrap().len() != 1 {
                    Some("測定中に他のモデルが読み込まれました。再測定してください。".into())
                } else {
                    None
                };
                (total, vram, warning)
            }
            Err(error) => (None, None, Some(error)),
        };
        Ok(Trial {
            translation,
            memory_bytes,
            vram_bytes,
            warning,
        })
    }
    .await;
    let cleanup = models::set_loaded(settings, false).await;
    match (outcome, cleanup) {
        (Ok(mut trial), Err(error)) => {
            trial.warning = Some(format!(
                "{} モデル解放失敗: {error}",
                trial.warning.unwrap_or_default()
            ));
            Ok(trial)
        }
        (Err(error), Err(cleanup)) => Err(format!("{error} / モデル解放失敗: {cleanup}")),
        (result, _) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cold_trial_measures_raw_response_and_cleans_up_even_on_failure() {
        use std::io::{Read, Write};
        for truncated in [false, true] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let settings = Settings {
                provider: llm::Provider::Ollama,
                base_url: format!("http://{}", listener.local_addr().unwrap()),
                model: llm::PLAMO_MODELS[0].into(),
                timeout_seconds: 10,
            };
            let server = std::thread::spawn(move || {
                let mut sequence = vec![
                    (
                        "GET /api/tags",
                        serde_json::json!({"models": llm::PLAMO_MODELS.map(|name| serde_json::json!({"name":name}))}),
                    ),
                    ("POST /api/generate", serde_json::json!({"done":true})),
                    ("POST /api/generate", serde_json::json!({"done":true})),
                    ("GET /api/ps", serde_json::json!({"models":[]})),
                    (
                        "POST /api/generate",
                        serde_json::json!({"done":true,"response":"Hello","load_duration":2500000000u64,"done_reason":if truncated {"length"} else {"stop"}}),
                    ),
                ];
                if !truncated {
                    sequence.push(("GET /api/ps", serde_json::json!({"models":[{"name":llm::PLAMO_MODELS[0],"size":1000,"size_vram":400}]})));
                }
                sequence.push(("POST /api/generate", serde_json::json!({"done":true})));
                for (index, (path, response)) in sequence.iter().enumerate() {
                    let start = std::time::Instant::now();
                    let mut stream = loop {
                        if let Ok((stream, _)) = listener.accept() {
                            break stream;
                        }
                        assert!(start.elapsed().as_secs() < 15, "request missing: {path}");
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    };
                    stream
                        .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                        .unwrap();
                    let mut data = Vec::new();
                    loop {
                        let mut buf = [0; 4096];
                        let n = stream.read(&mut buf).unwrap();
                        assert!(n > 0);
                        data.extend_from_slice(&buf[..n]);
                        if let Some(end) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                            let headers = String::from_utf8_lossy(&data[..end]).to_lowercase();
                            let len: usize = headers
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length: "))
                                .unwrap_or("0")
                                .parse()
                                .unwrap();
                            if data.len() >= end + 4 + len {
                                break;
                            }
                        }
                    }
                    let request = String::from_utf8(data).unwrap();
                    assert!(request.starts_with(path));
                    if path.starts_with("POST") {
                        let body: Value =
                            serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap())
                                .unwrap();
                        if index == 4 {
                            assert_eq!(body["raw"], true);
                            assert_eq!(body["keep_alive"], -1);
                            assert!(body["prompt"]
                                .as_str()
                                .unwrap()
                                .ends_with("ko<|plamo:msg|>"));
                        } else {
                            assert_eq!(body["keep_alive"], 0);
                        }
                    }
                    let body = response.to_string();
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
                }
            });
            let result = run(&settings, "こんにちは", TargetLanguage::Korean).await;
            server.join().unwrap();
            if truncated {
                assert!(result.is_err());
            } else {
                let trial = result.unwrap();
                assert_eq!(trial.translation.text, "Hello");
                assert_eq!(trial.translation.load_seconds, Some(2.5));
                assert!(trial.translation.elapsed_seconds > 0.0);
                assert_eq!(trial.memory_bytes, Some(1000));
                assert_eq!(trial.vram_bytes, Some(400));
                assert!(trial.warning.is_none());
            }
        }
    }
    #[test]
    fn memory_matches_model_and_preserves_missing_values() {
        let body = serde_json::json!({"models":[{"name":"other","size":999},
            {"model":"wanted","size":123,"size_vram":0}]});
        assert_eq!(memory(&body, "wanted"), (Some(123), Some(0)));
        assert_eq!(memory(&body, "missing"), (None, None));
        assert_eq!(memory(&body, "other"), (Some(999), None));
    }
}
