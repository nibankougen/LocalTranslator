mod comparison;
mod llm;
mod models;
use tauri::Manager;

#[tauri::command]
async fn compare_translation(
    settings: llm::Settings,
    text: String,
    target: llm::TargetLanguage,
) -> Result<comparison::Trial, String> {
    comparison::run(&settings, &text, target).await
}

#[tauri::command]
async fn translate(
    settings: llm::Settings,
    text: String,
    target: llm::TargetLanguage,
) -> Result<String, String> {
    llm::translate(&settings, &text, target).await
}

#[tauri::command]
async fn list_models(settings: llm::Settings) -> Result<Vec<String>, String> {
    llm::list_models(&settings).await
}

#[tauri::command]
async fn start_ollama(
    settings: llm::Settings,
    manager: tauri::State<'_, models::ModelManager>,
) -> Result<(), String> {
    models::start_server(&settings, &manager).await
}

#[tauri::command]
async fn running_models(settings: llm::Settings) -> Result<Vec<String>, String> {
    models::running(&settings).await
}

#[tauri::command]
async fn set_model_loaded(settings: llm::Settings, loaded: bool) -> Result<(), String> {
    models::set_loaded(&settings, loaded).await
}

#[tauri::command]
async fn pull_model(
    settings: llm::Settings,
    progress: tauri::ipc::Channel<models::PullProgress>,
    manager: tauri::State<'_, models::ModelManager>,
) -> Result<(), String> {
    models::require_ollama(&settings)?;
    let (sender, mut receiver) = tokio::sync::watch::channel(false);
    {
        let mut slot = manager
            .download
            .lock()
            .map_err(|_| "ダウンロードの状態を取得できません。")?;
        if slot.is_some() {
            return Err("ダウンロードは既に実行中です。".into());
        }
        *slot = Some(sender);
    }
    struct Reset<'a>(&'a models::ModelManager);
    impl Drop for Reset<'_> {
        fn drop(&mut self) {
            if let Ok(mut slot) = self.0.download.lock() {
                slot.take();
            }
        }
    }
    let _reset = Reset(&manager);
    let _ = progress.send(models::PullProgress {
        status: "starting".into(),
        digest: None,
        total: None,
        completed: None,
    });
    tokio::select! {
        result = models::pull(&settings, |event| { let _ = progress.send(event); }) => result,
        _ = receiver.changed() => Err("ダウンロードを中止しました。".into()),
    }
}

#[tauri::command]
fn cancel_model_download(manager: tauri::State<'_, models::ModelManager>) -> Result<(), String> {
    let slot = manager
        .download
        .lock()
        .map_err(|_| "ダウンロードの状態を取得できません。")?;
    if let Some(sender) = slot.as_ref() {
        let _ = sender.send(true);
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(models::ModelManager::default())
        .invoke_handler(tauri::generate_handler![
            translate,
            compare_translation,
            list_models,
            start_ollama,
            running_models,
            set_model_loaded,
            pull_model,
            cancel_model_download
        ])
        .build(tauri::generate_context!())
        .expect("Tauriアプリの起動に失敗しました")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<models::ModelManager>().stop_owned_server();
            }
        });
}
