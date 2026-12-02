# 参考配乐分析与纯代码配乐合成

本工作台支持在不依赖云端 AI 音乐服务的前提下，完成**参考视频配乐分析 → 声明式乐谱设计 → 离线纯代码合成 → 音画同源渲染与口播自动闪避混音**全链路。

## 三步工作流

### 1. 只读分析参考视频配乐（`reference:listen`）

```bash
node cli/remake.js reference:listen <参考ID> [--start T --end T --backend auto|node|python]
```

- 只读取 `SOURCE.json` 指向的原片，不复制、不修改原片，也不改动 `SOURCE.json` 或 `catalog.json`。
- 默认使用内置零依赖 **Node.js + FFmpeg DSP 引擎**（`--backend node`）：解码 PCM 后提取精确 BPM、节拍与小节重拍（`beats` / `downbeats`）、分频鼓点（`kick` / `snare` / `hat`）、100 fps 频段包络、12 半音色度与调性/和弦级数、段落结构与 Drop 卡点、人声活跃区间。
- 当本机安装 `librosa`、`scipy`、`numpy`、`soundfile`（可选加 `demucs`）时，可通过 `--backend python` 运行 [scripts/audio-listen.py](../scripts/audio-listen.py) 做分轨级高精度分析（借鉴 `pdoom-video` 离线分析管线，同时支持 `uv run` 按需运行）。
- 产物原子发布到 `references/<参考ID>/listen/`：
  - `audio.json`（schema: `video-remake.reference-listen@1`）：完整结构化特征与包络数据。
  - `summary.md`：精简音乐分析笔记，`agent:plan` / `agent:run` 会自动随 `ANALYSIS.md`、`TIMELINE.md` 载入。
  - `qa.svg`：零依赖可视化检查图，展示全混音/低频/高频/人声包络、节拍线、强拍线、鼓点标记与段落和弦。

### 2. 基于分析生成原创乐谱蓝图（`soundtrack:design`）

```bash
node cli/remake.js soundtrack:design <制作slug> [--video 包名 --ref 参考ID --seed N --style slap-house|electro-runway|tech-pulse|lofi-chill|cinematic-minimal --bpm N --key F --scale minor --duration SEC --force]
```

- 读取 `listen/audio.json` 的节拍、调性气质、段落能量和 Drop 卡点，通过带种子的 `mulberry32` 随机数生成全新的原创 `soundtrack.json`（schema: `video-remake.soundtrack@1`），不照搬原曲旋律。
- 若目标为 `film@1` 代码视频包，自动把 `bpm`、段落 `beats`、`beatTimes`、`downbeats`、`dropTime` 和 `soundtrack` 指针同步写入 `film.json`，实现**音画同源**（不破坏 `film.json` 的整数帧时长约定）。

### 3. 纯代码离线合成与自动闪避混音（`soundtrack:render`）

```bash
node cli/remake.js soundtrack:render <制作slug> [--video 包名 --from FILE --voice FILE --out FILE --renderer auto|dsp|fluidsynth --soundfont FILE --force]
```

- **默认引擎 `dsp`（零外部依赖）**：48 kHz 立体声离线多轨合成器，包含 Slap/Saw/FM 贝斯、Pitch-Drop 底鼓、多层拍手军鼓、6 振荡器金属踩镲、立体声失谐 Pad、FM 主旋律 Pluck（配节拍同步乒乓延迟）、Riser/Impact 转场音效、底鼓侧链律动（Kick Sidechain Pumping）和 Schroeder 立体声混响。
- **可选引擎 `fluidsynth`**：将乐谱编码为标准 SMF Format 1 MIDI（并输出 `assets/soundtrack.mid`），调用本机 `fluidsynth` 与开源 `.sf2` / `.dls` 音源渲染真实乐器音色。
- **母带与口播闪避**：经 `ffmpeg` 完成高通滤波、轻压缩与 `-14 LUFS` 响度统一；传入 `--voice <口播音频>` 时，自动对配乐中频（`2.2 kHz`）做让位 EQ 并用 `sidechaincompress` 在说话区间平滑闪避。
- 渲染完成后，会把实际合成的 `onsets`（`kick` / `snare` / `hat` / `hit`）与 100 fps `envelopes` 回写到 `soundtrack.json`。

## 音画同源与 `.video` 模板集成

- **`film` 引擎页面消费**：`runtime/film.js` 提供 `loadSoundtrack()` 与纯确定性采样函数 `audioAt(soundtrack, t)`，任意时刻 `t` 可读取 `kick / snare / hat / hit / rms / low / high / beatPhase / barPhase / section`，确保浏览器预览与无头 Chrome 逐帧渲染完全一致。
- **离线渲染与预览**：`tools/render.mjs` 在页面未提供 `exportWav()` 时自动封装 `assets/soundtrack.wav`；`tools/build.mjs` 单文件构建自动内嵌 `soundtrack.json`；`runtime/preview.js` 预览自动同步播放 `assets/soundtrack.wav`。
- **模板收编**：通过 `remake video:template` 收成模板并 `video:pack` 打包后，`soundtrack.json` 与 `assets/soundtrack.wav` 随包保留；使用者不填 `voice`/`music` 时沿用内置配乐，同时填写 `voice` 和 `music` 时自动启用中频让位 EQ + `sidechaincompress` 口播闪避混音。

## 网页工作台操作

- **参考视频页（`/references`）**：卡片直接显示已分析配乐的 `BPM / 调性 / 风格` 徽章；点击「♪ 分析配乐 / 查看配乐」打开配乐分析弹窗，可一键运行 `reference:listen`、切换引擎、查看内嵌 `qa.svg` 波形卡点图、段落表与 Markdown 摘要。
- **项目页「配乐工坊」页签**：在同一页面完成「分析绑定参考原片 → 切换风格/BPM/调性/随机种子生成原创 `soundtrack.json` 并同步 `film.json` → 离线合成 `soundtrack.wav` → 试听与段落跳转核对（播放时实时高亮当前段落和节拍脉冲）」。
