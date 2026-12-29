# pi-voice-ru

Диктовка для [pi](https://pi.dev): ввод на русском с учётом IT-терминов. Нажал `ctrl+q` — сказал — текст в редакторе. Работает локально.

## Установка

```bash
pi install git:github.com/recoilme/pi-voice-ru
```

Модель скачается при первом нажатии: спросит подтверждение, покажет прогресс над редактором, проверит sha256. Ляжет в `~/.cache/pi-voice-models/`.

## Клавиши

| | |
| ------------ | ------------------------------------------------ |
| `ctrl+q`     | запись; ещё раз или `Space` — стоп и вставить текст |
| `/voice`     | то же командой                                   |
| `/voice-setup` | настройки: кнопка, модель, конфиг              |
| `/voice-model` | модель; `/voice-model dev-10k` — переключить сразу |

## Настройки

`/voice-setup` открывает меню: `Кнопка`, `Модель`, `Закрыть`. Кнопка записывается нажатием — модификатор плюс клавиша, `Enter` сохранить, `Esc` отмена. Комбинации, занятые в pi, помечаются предупреждением. Сохранённая кнопка работает сразу: расширение себя перезагружает.

## Экран

Одна строка над редактором — прогресс загрузки, метр записи и результат:

```
● 0:03  ▁▂▅▇█▇▅▃▂▁▁▂▄▆▅▃▂▁▁▁   Space стоп и вставить
```

Таймер идёт и при молчании. После остановки там же `Распознаю…`, потом `✓ 4.2s аудио → 178 ms`, строка живёт 6 секунд.

## Конфиг

`~/.pi/agent/pi-voice-ru.json`:

```json
{ "model": "multilingual", "modelsDir": "~/.cache/pi-voice-models", "shortcut": "ctrl+q" }
```

`model` — ключ из таблицы ниже, имя `.gguf` внутри `modelsDir` или абсолютный путь. `device` — id входного устройства, по умолчанию системный микрофон. `shortcut` — кнопка диктовки в синтаксисе `docs/keybindings.md`; меняется в `/voice-setup`, руками в файле — через `/reload`.

| ключ           | файл на Hugging Face                                                                                                                       | sha256      | размер |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | ------ |
| `multilingual` | [gigaam-multilingual-v2-e2e-rnnt-Q8_0.gguf](https://huggingface.co/handy-computer/gigaam-multilingual-v2-e2e-rnnt-gguf/blob/main/gigaam-multilingual-v2-e2e-rnnt-Q8_0.gguf) | `7918692c…` | 789 МБ |
| `dev`          | [GigaAM-Dev-Q8_0.gguf](https://huggingface.co/alesha-pro/GigaAM-Dev-GGUF/blob/main/GigaAM-Dev-Q8_0.gguf)                                   | `058bf20a…` | 243 МБ |
| `dev-10k`      | [GigaAM-Dev-10K-Q8_0.gguf](https://huggingface.co/alesha-pro/GigaAM-Dev-GGUF/blob/main/GigaAM-Dev-10K-Q8_0.gguf)                           | `357dd506…` | 243 МБ |

`multilingual` — базовая [GigaAM Multilingual v2](https://huggingface.co/ai-sage/GigaAM-Multilingual-v2) (21 язык: русский, английский, казахский, узбекский, армянский, азербайджанский, туркменский, грузинский, киргизский, таджикский и другие), конвертация [handy-computer](https://huggingface.co/handy-computer/gigaam-multilingual-v2-e2e-rnnt-gguf), язык определяется сам. Язык не переключается и не переводится: модель не стриминговая, `auto` — единственный режим. `dev` и `dev-10k` — файнтюны [alesha-pro/GigaAM-Dev-GGUF](https://huggingface.co/alesha-pro/GigaAM-Dev-GGUF) поверх [GigaAM v4](https://huggingface.co/ai-sage/GigaAM-v4), только русский.

## Скорость и качество

M4 Pro, Metal, `transcribe-cpp` 0.6.0: 18,34 с аудио → 178 мс (RTF 0.010), 2,83 с → 19 мс, загрузка модели ~44 мс. Модель грузится заранее, первое нажатие за загрузку не платит. Цифры — с M4 Pro; на другом железе другой бэкенд и другие числа.

Кванты на GigaAM не влияют: Q4_K_M, Q6_K, Q8_0 и F16 дают побуквенно одинаковый текст — F16 за +213 МБ смысла не имеет. Файнтюн лучше базы на терминах: «Cursor», «Claude Code», «Triton», «H100» распознаются, база слышит «курсер» и «клод коут».

## Ограничения

- Упор на русский: термины вроде Kubernetes/Docker иногда пишутся русскими буквами. Мультиязычная модель понимает 21 язык, но интерфейс и подсказки рассчитаны на русскую диктовку.
- Не только мак: готовые бинарники есть под macOS (arm64 — Metal, x64 — CPU), Linux x64/arm64 и Windows x64. Сборки `transcribe-cpp` для Windows ARM64 нет.
- Linux/Windows: без Vulkan модель считает на CPU, медленнее. Windows x64 — нужен Microsoft Visual C++ 2015–2022 Redistributable версии 14.40+.
- Микрофон: разрешение выдаётся один раз (на macOS — System Settings → Privacy & Security → Microphone).
- `npm run smoke` без аргумента синтезирует фразу через `say` — это только macOS; с файлом нужен `ffmpeg`.

## Проверка

```bash
npm i
npm run typecheck
npm run smoke     # загрузка модели и распознавание фразы или своего файла
```

## Лицензия

MIT.
