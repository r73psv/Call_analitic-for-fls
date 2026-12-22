/// Зафиксированное архитектурное решение по конкурирующему аудио (ТЗ п. 3.1, приёмка п. 8):
///
/// Политика: `pauseWithCleanCutAndHeartbeat` (пауза с корректным закрытием текущего сегмента,
/// поддержкой `heartbeat_only: true` во время паузы и автоматическим возобновлением записи).
///
/// Обоснование для Android-телефонов:
/// 1. При входящем/исходящем звонке или эксклюзивной потере аудиофокуса (`AUDIOFOCUS_LOSS`,
///    `AUDIOFOCUS_LOSS_TRANSIENT`) Android OS отбирает микрофон или подмешивает тишину/ошибку
///    в `AudioRecord`. Попытка «игнорировать» приводит к повреждённым или нулевым WAV-файлам.
/// 2. При кратковременном ducking (подсказка навигатора, уведомление — `AudioInterruptionType.duck`),
///    микрофон в Android не отзывается: клиент продолжает запись без разрыва сегмента.
/// 3. При потере фокуса (`pause` / `unknown` / телефонный звонок):
///    - текущий незавершённый сегмент немедленно финализируется с честными `duration_sec`,
///      `size_bytes`, `sha256` и ставится в очередь (данные до звонка не теряются);
///    - клиент переходит в состояние `pausedAudioFocus` и продолжает слать `heartbeat_only: true`
///      каждые `heartbeatIntervalSec`, чтобы источник в админке оставался `online`;
///    - по завершении прерывания (`end`) запись нового 60-сек сегмента стартует автоматически.
enum AudioFocusAction {
  continueRecording,
  pauseCleanCutAndResumeAfter,
  resumeRecording,
}

enum CompetingAudioEventKind {
  duckStart,
  duckEnd,
  exclusiveLossStart,
  exclusiveLossEnd,
  becomingNoisy,
}

class AudioFocusPolicy {
  static const String policyId = 'pause_with_clean_cut_and_heartbeat';

  const AudioFocusPolicy();

  AudioFocusAction decide(CompetingAudioEventKind event) {
    switch (event) {
      case CompetingAudioEventKind.duckStart:
      case CompetingAudioEventKind.duckEnd:
      case CompetingAudioEventKind.becomingNoisy:
        // Навигатор / уведомление / отключение гарнитуры не требуют разрыва записи
        return AudioFocusAction.continueRecording;
      case CompetingAudioEventKind.exclusiveLossStart:
        // Телефонный звонок или эксклюзивный захват микрофона: корректно режем и ставим на паузу
        return AudioFocusAction.pauseCleanCutAndResumeAfter;
      case CompetingAudioEventKind.exclusiveLossEnd:
        // Звонок завершён: немедленно возобновляем запись нового сегмента
        return AudioFocusAction.resumeRecording;
    }
  }
}
