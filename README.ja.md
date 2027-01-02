# AI Canvas Tauri

[简体中文](README.md) · [English](README.en.md) · **日本語** · [한국어](README.ko.md)

<p align="center">
  <img src="public/icons.svg" alt="AI Canvas Tauri Icon" width="140" height="140" />
</p>

**AI Canvas は、素材を手元のパソコンで管理しながら、AI による画像・動画の生成から映像編集までを一つのプロジェクトで進められるデスクトップアプリです。**

例えば、キャラクターの設定画を複数の画像ノードにつないで構図を見比べ、気に入った絵を絵コンテに配置できます。連続ドラマなら、各話のキャンバスを分けたまま、登場人物やロケーション、小道具の資料を全話で共有できます。

**[公式サイト](https://aicanvasai.top/) · [オンライン体験](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap) · [デスクトップ版](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest) · [マニュアル（中国語）](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [作品を共有](https://github.com/Tenney95/AI-Canvas-tauri/discussions) · [Afdian で支援](https://ifdian.net/a/AI-Canvas) · [開発に参加](#共同開発者)**

[![GitHub Stars](https://img.shields.io/github/stars/Tenney95/AI-Canvas-tauri?style=flat&label=Star%20on%20GitHub)](https://github.com/Tenney95/AI-Canvas-tauri/stargazers)
![Version](https://img.shields.io/badge/version-0.12.4-6366f1)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![React](https://img.shields.io/badge/React-19-61dafb)
![React Flow](https://img.shields.io/badge/React_Flow-12-ff0072)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6)
![License](https://img.shields.io/badge/license-source--available-f59e0b)

[主な機能](#主な機能) · [クイックスタート](#クイックスタート) · [画面プレビュー](#画面プレビュー) · [スポンサー](#スポンサー) · [ソースから起動する](#ソースから起動する) · [ドキュメント](#ドキュメント) · [ライセンス](#ライセンス)

## 主な機能

| 制作工程 | できること |
| --- | --- |
| [キャンバスと素材](https://tenney95.github.io/AI-Canvas-tauri/manual.html#canvas) | 文章、画像、映像、音声、メモを並べ、ノードをつないでプロンプトや参考資料を渡せます。よく使う素材はフォルダーとタグで整理できます。 |
| [脚本と各話の構成](https://tenney95.github.io/AI-Canvas-tauri/manual.html#script-asset-extraction) | あらすじや各話の脚本を書き、人物相関図を作成できます。全話の脚本から登場人物や場所、小道具を抽出し、内容を確認してからライブラリに登録して各話に割り当てます。 |
| [絵コンテとカメラ](https://tenney95.github.io/AI-Canvas-tauri/manual.html#director) | カットごとに構図、動き、セリフ、尺を決めます。3D モデルでカメラの位置を試し、ディレクター画面で動きを確認してから、Blender でシーンを作り込めます。 |
| [生成とワークフロー](https://tenney95.github.io/AI-Canvas-tauri/manual.html#comfy) | モデル提供サービス、ローカルの ComfyUI、クラウドのワークフローに接続し、画像の一括生成や映像、ナレーション、音楽の制作ができます。 |
| [アニメーションと編集](https://tenney95.github.io/AI-Canvas-tauri/manual.html#shotlist-timeline) | コマ単位で編集して GIF や連番画像に書き出せます。完成した映像を絵コンテ順にタイムラインへ送り、字幕、音声、トランジションを調整して書き出します。 |
| [AI アシスタント](https://tenney95.github.io/AI-Canvas-tauri/manual.html#assistant) | プロジェクトの資料を基に脚本の推敲、絵コンテの確認、キャンバスの編集を依頼できます。読み取り専用の計画、変更ごとの承認、自律実行を選べます。 |
| [プラグインと MCP](https://tenney95.github.io/AI-Canvas-tauri/manual.html#plugins) | 独自のノードやツールを追加できます。アシスタントから外部 MCP サービスを利用したり、外部クライアントにキャンバスの操作を許可したりできます。 |
| [保存と受け渡し](https://tenney95.github.io/AI-Canvas-tauri/manual.html#storage) | プロジェクトと素材をローカルフォルダーに保存します。パッケージにまとめて他の人に渡したり、S3 互換ストレージを介して素材を手動で同期したりできます。 |

> **外部ツールを接続する前に権限を確認してください。** Python プラグインは現在のユーザー権限で動作します。MCP による外部制御は初期状態では無効です。トークンを持つクライアントはプロジェクトの変更や削除、有料モデルの呼び出しができます。

## クイックスタート

- **キャンバスを試す**　[ブラウザーデモ](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap)で「在浏览器里试用」をクリックし、ノードを動かしたり、線でつないだり、メモを書き込んだりします。生成やローカルファイルの操作にはデスクトップ版が必要です。
- **絵コンテを作る**　[デスクトップ版](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest)で新しいプロジェクトを作り、画像ノードに参考画像を読み込みます。絵コンテを追加し、「駅に着く」「手紙を渡す」「列車が出発する」の 3 行に分けます。最初の行に画像ノードをドラッグします。[練習手順（中国語）](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-no-key)に API キーは不要です。
- **画像を生成する**　設定 → API Key でプロバイダーを追加し、モデルを選んで保存します。[画像生成ノード](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-generate)で試してみましょう。クラウドサービスには選択した入力内容が送られ、利用料がかかる場合があります。

## 画面プレビュー

![AI Canvas Tauri Screenshot](public/screenshot.png)

## スポンサー

### 個人としてのご支援

AI Canvas Tauri の継続的な開発を応援していただける方は、[Afdian](https://ifdian.net/a/AI-Canvas) からご支援いただけます。支援は任意ですので、無理のない範囲でご検討ください。フィードバック、Star、プロジェクトの紹介、コードへの貢献も大きな支えになります。

支援収入の大部分を優れたコード貢献者と分配し、真剣に開発へ参加する方々もプロジェクトの成長による収益を分かち合えるようにします。具体的な選考・分配方法は後日公開します。詳しくは [Afdian の固定記事](https://ifdian.net/p/172129e4e27a11f1b27452540025c377)をご覧ください。

### プロジェクトスポンサー

<table>
  <tr>
    <td align="center" width="140">
      <a href="https://www.runninghub.ai/call-api?source=github"><img src="doc/images/sponsors/runninghub-logo.png" alt="RunningHub API" width="80" height="80"></a><br>
      <a href="https://www.runninghub.ai/call-api?source=github"><strong>RunningHub API</strong></a>
    </td>
    <td>
      <strong>本プロジェクトをご支援いただいている <a href="https://www.runninghub.ai/call-api?source=github">RunningHub API</a> に感謝します！</strong>
      <ul>
        <li>Seedance、Kling、MiniMax、Nano Banana、Veo など、<strong>400 以上のモデルと 8,000 以上のバージョン</strong>を提供。国際版モデルにもアクセスできます。</li>
        <li><strong>高い同時実行性能と従量課金</strong>に対応。Seedance のオンラインツールは <strong>0.21 元／秒から（人民元）</strong>利用できます。</li>
        <li><strong>脚本から完成動画まで</strong>、無限キャンバス、ComfyUI、AI エージェントなどのオンラインツールで制作できます。</li>
        <li><strong>ひとつのプラットフォーム</strong>で LLM、マルチモーダル、ワークフローの各 API と AI アプリを利用できます。</li>
      </ul>
      <a href="https://www.runninghub.ai/call-api?source=github">モデルと API を見る</a> · 割引や API の無料テストについては <a href="mailto:zhenyuedong@haima.me">zhenyuedong@haima.me</a> までお問い合わせください。<br>
      <sub>モデル、バージョン、料金、特典、利用権限は RunningHub の公式情報とアカウントの契約内容に準じます。</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="140">
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><img src="doc/images/sponsors/metasota-logo.png" alt="Meta Sota（秘塔科技）" width="120"></a><br>
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><strong>Meta Sota</strong></a>
    </td>
    <td>
      <strong>MiniMax H3 動画生成 API｜Meta Sota（秘塔科技）</strong>
      <ul>
        <li><strong>8,000 基の GPU</strong> を使用。768p は <strong>0.01 元／秒</strong>から、1080p は <strong>0.016 元／秒</strong>から利用できます（いずれも人民元）。</li>
        <li>最長 <strong>30 秒</strong>の動画を一度に生成でき、OpenAI 互換 API と ComfyUI に対応します。Meta Sota によると、ローカル環境でモデルを運用するよりも低コストです。</li>
        <li>【HappyWan】期間限定で42%オフ！</li>
      </ul>
      <a href="https://metaso.cn/minimax-h3/?s=tauri">専用リンクから登録</a>すると、無料クレジットと限定割引を受けられます。
    </td>
  </tr>
</table>

## 技術スタック

| 技術 | 用途 |
| --- | --- |
| [Tauri 2](https://tauri.app/) + Rust | デスクトップシェル、ウィンドウ、ファイル、アップデート、ローカルモデル、システム機能 |
| [React 19](https://react.dev/) + TypeScript 6 | UI、ドメイン型、厳格な型チェック |
| [React Flow 12](https://reactflow.dev/) | ノードキャンバス、接続、ビュー制御 |
| [Zustand 5](https://zustand.docs.pmnd.rs/) | スライス化されたグローバル状態管理 |
| [Tailwind CSS 3](https://tailwindcss.com/) | コンポーネントスタイルと `canvas-*` デザイントークン |
| [Vitest](https://vitest.dev/) | 自動テスト |
| SQLite | デスクトップのプロジェクト、キャンバス、動画編集、プロジェクト内の会話 |
| IndexedDB | ローカル設定とアプリ共通データ |

## ソースから起動する

### 必要環境

以下のコマンドはリポジトリのルートで実行します。フロントエンドには Node.js 22.x（22.13.0 以降）または 24.x と npm が必要です。デスクトップ版の開発には Rust と [Tauri のシステム依存関係](https://v2.tauri.app/start/prerequisites/)、Windows ではさらに CMake と Visual Studio の「C++ によるデスクトップ開発」ワークロードが必要です。

ツールの設定とトラブル対処は[開発ガイド](doc/开发指南.md)を参照してください。軽量版のディレクターは Blender なしで使えます。Blender での編集と AI によるセット制作に必要な追加ツールは[導入ガイド](doc/导演台与Blender模块.md#手动安装)にまとめています。いずれも中国語です。

### 依存関係のインストール

```bash
# ロックファイルに従って依存関係をインストール
npm ci
```

### 開発環境の起動

```bash
# デスクトップアプリとフロントエンドを起動
npm run tauri dev

# Web 版のみ開発する場合はこちらを実行 (http://localhost:1420)
npm run dev
```

### チェックとビルド

```bash
# Lint、アプリとテストの型チェック、単体テスト
npm run check

# フロントエンドをビルド
npm run build

# フロントエンドと MCP アダプターを含むデスクトップ版をビルド
npm run tauri build
```

## ドキュメント

- [オンラインマニュアル（中国語）](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [オフライン版 HTML](site/manual.html) · [リリースノート](https://github.com/Tenney95/AI-Canvas-tauri/releases)
- [MCP とコマンドラインツール（中国語）](doc/MCP控制模块.md)
- [モジュール一覧（中国語）](doc/文档导航.md)
- [開発指南](doc/开发指南.md): 環境、コマンド、ディレクトリ、開発規約、デバッグ、FAQ（中国語）
- [アーキテクチャ説明](doc/架构说明.md): コアモジュール、データフロー、セキュリティ境界、パフォーマンス設計（中国語）
- [プラグイン開発規約（中国語）](doc/插件开发规范.md): Manifest、JavaScript／Python、ノード、UI、権限と公開手順
- [ComfyUI ワークフロー統合説明](doc/ComfyUI工作流集成说明.md): インポート、IO ノード検出、コンテンツ・パラメータ注入、結果取得（中国語）
- [対話式キャンバスアシスタント機能方案](doc/对话式画布助手-功能方案.md)
- [対話アシスタント Agent 能力実施方案](doc/对话助手-Agent能力实施方案.md)
- [パッケージングとリリース手順](doc/打包与发版流程.md)

長期的なエンジニアリング境界はリポジトリ内の [AGENTS.md](AGENTS.md) に準拠し、アーキテクチャ決定記録は [`doc/adr/`](doc/adr/) にあります。

## ライセンス

本プロジェクトは **AI Canvas Tauri Source-Available License** に基づいて提供されます。全文は [LICENSE](LICENSE) をご覧ください。

学習、研究、社内利用、改変、統合利用は許可されています。許可のないスキン販売、ホワイトラベル配布、ソースコード転売、商業再配布、および本プロジェクトを同種製品として商業化することは禁止されています。

本プロジェクトは OSI 定義におけるオープンソースではありません。商用ライセンスをご希望の場合は著作権者にお問い合わせください。

### サードパーティ素材

キャンバスノートのツールバーとプロパティパネルのビジュアルデザインは [Excalidraw](https://github.com/excalidraw/excalidraw) を参考にしています。ライセンスは [doc/licenses/excalidraw-MIT.txt](doc/licenses/excalidraw-MIT.txt) をご覧ください。

## 連絡先

Discord: [AI Canvas コミュニティに参加](https://discord.gg/wZ5Qqab78B)

開発コミュニケーション QQ グループ: 873354155

## 共同開発者

一緒に AI Canvas Tauri を育てる開発者を募集しています。React / TypeScript、Tauri / Rust、モデル・ワークフロー連携、プラグイン、ドキュメント、翻訳など、さまざまな形での参加を歓迎します。

1. [開発ガイド](doc/开发指南.md)と[モジュール一覧](doc/文档导航.md)（いずれも中国語）を読み、既存の構成と開発ルールを確認してください。
2. 再現可能な不具合は [Issues](https://github.com/Tenney95/AI-Canvas-tauri/issues) へ、提案や相談は [Discussions](https://github.com/Tenney95/AI-Canvas-tauri/discussions) へお寄せください。大きな変更は、着手前に方向性と範囲を相談してください。
3. 小さな改善から始め、[Pull Request](https://github.com/Tenney95/AI-Canvas-tauri/pulls) には解決する問題、変更内容、検証内容を記載してください。

優れたコード貢献者との収益分配については、[個人としてのご支援](#個人としてのご支援)をご覧ください。具体的な選考・分配方法は後日公開します。

これまでに貢献してくださった皆さんに感謝します。

<p>
  <a href="https://github.com/zhurui0523" title="zhurui0523"><img src="https://images.weserv.nl/?url=github.com/zhurui0523.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="zhurui0523" /></a>
  <a href="https://github.com/stars-one" title="stars-one"><img src="https://images.weserv.nl/?url=github.com/stars-one.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="stars-one" /></a>
  <a href="https://github.com/luckcatlin2000" title="luckcatlin2000"><img src="https://images.weserv.nl/?url=github.com/luckcatlin2000.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="luckcatlin2000" /></a>
  <a href="https://github.com/Lazzz-y" title="Lazzz-y"><img src="https://images.weserv.nl/?url=github.com/Lazzz-y.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="Lazzz-y" /></a>
  <a href="https://github.com/lalanbv" title="lalanbv"><img src="https://images.weserv.nl/?url=github.com/lalanbv.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="lalanbv" /></a>
  <a href="https://github.com/xiaozangao" title="xiaozangao"><img src="https://images.weserv.nl/?url=github.com/xiaozangao.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="xiaozangao" /></a>
  <a href="https://github.com/orlova851986-debug" title="orlova851986-debug"><img src="https://images.weserv.nl/?url=github.com/orlova851986-debug.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="orlova851986-debug" /></a>
</p>
