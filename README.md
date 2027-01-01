# nfs2openpiano — NSF / GBS → OpenPiano

NES・ゲームボーイの音楽フォーマット **NSF**（`.nsf`）と **GBS**（`.gbs`）から音符を抽出し、
MCP で接続した **OpenPiano** に送ってピアノで演奏させるアプリです。
ブラウザ GUI・Electron デスクトップアプリ・コマンドライン CLI の 3 通りで使えます。
（Electron デスクトップ版は **Windows のみ** 対応です）

## 最新リリース

**[▶ 最新リリースをダウンロード（GitHub Releases）](https://github.com/heruheru3/nsf2openpiano/releases/latest)**

現在の最新版は **v0.2.2（2027-01-01）** です。
[リリースページ](https://github.com/heruheru3/nsf2openpiano/releases/tag/v0.2.2) から Windows 用ポータブル版 **`nsf2openpiano-0.2.2-portable.exe`** をダウンロードできます（Node.js 不要・インストール不要。ダウンロードしてダブルクリックするだけで起動します）。

### v0.2.2 の主な変更点

- **Electron 版: 背面 OpenPiano の自動復旧** — レンダラのクラッシュ・応答なし・読み込み失敗・予期せぬ閉鎖を検知して背面ウィンドウを作り直し、MCP 接続断が続くときは自動で再読み込みします。背面ウィンドウのバックグラウンド間引きも無効化しました。
- **Electron 版: スリープ明けに背面 OpenPiano が透明になる問題に対応** — スリープ復帰時に背面ウィンドウを自動で作り直します。トップバーの「⟳ 再読込」もウィンドウ作り直し方式に変更しました。
- **Electron 版: 前面化時に背面 OpenPiano も前面へ** — アプリをクリック・Alt+Tab・タスクバーから前面に戻したとき、背面 OpenPiano も一緒に前面へ持ち上げるよう修正しました。
- **ドキュメント整理** — README を概要・インストール・使い方・機能説明中心に刷新し、詳細を [DEVELOPMENT.md](DEVELOPMENT.md)、更新履歴を [HISTORY.md](HISTORY.md) に分離しました。

過去のリリース: [Releases](https://github.com/heruheru3/nsf2openpiano/releases) ／ 更新履歴: [HISTORY.md](HISTORY.md)

## 対応フォーマット

| フォーマット | 拡張子 | 音源 | 抽出チャンネル |
|---|---|---|---|
| NSF | `.nsf` | NES APU ＋ 拡張音源（VRC6 / FDS / N163 / MMC5） | 矩形波1・矩形波2・三角波 ＋ 拡張音源 |
| GBS | `.gbs` | ゲームボーイ APU | 矩形波1・矩形波2・ウェーブ |

ノイズと DPCM は使いません。抽出した音符は OpenPiano の `play_music` に `notes` タイムライン（JSON）として渡します。

## インストール

### Electron 版（Windows のみ・Node.js 不要）— おすすめ

Windows 用のポータブル版 **`nsf2openpiano-<バージョン>-portable.exe`**（最新は `nsf2openpiano-0.2.2-portable.exe`）を、
[最新リリース](https://github.com/heruheru3/nsf2openpiano/releases/latest) からダウンロードしてダブルクリックするだけで起動できます。
**Node.js・npx・インストール作業は不要です。**

- **Windows のみ対応**（x64）。単体の exe として動作するポータブル版です（インストール作業は不要）。
- 設定は `%APPDATA%\nsf2openpiano\` に保存されます。
- OpenPiano はアプリが自動で起動・背面表示します。

ソースから起動・ビルドする場合（開発者向け・Node.js 22.12+ と pnpm が必要）:

```powershell
cd nfs2midi
pnpm install        # 初回のみ
pnpm start          # Electron 版を起動
pnpm run pack       # 配布用パッケージを dist-electron\ に作成（unpacked のみ）
build-win.bat       # ポータブル exe をビルド
```

### ブラウザ GUI・CLI 版（Node.js が必要）

#### 必要なもの

- **Node.js 22.12+ / npx**（ブラウザ GUI・CLI で使用）
- **pnpm**（任意。`pnpm` コマンドを使う場合）
- **OpenPiano を開くブラウザ**（公開サイト `https://openpiano.net/?mcp=4177` またはローカル `http://127.0.0.1:5173/`）
  - MCP サーバーは既定で `npx -y openpiano` を自動起動するため、OpenPiano リポジトリの clone は不要です

#### セットアップ

```powershell
git clone https://github.com/heruheru3/nsf2openpiano.git
cd nfs2openpiano/nfs2midi
pnpm install
```

以降のコマンド例は `nfs2midi/` ディレクトリで実行します。

## 使い方

### GUI アプリ（ブラウザ）

```powershell
cd nfs2midi
pnpm gui            # または start-gui.bat
```

`http://127.0.0.1:5180/` を開きます。

1. 左の一覧から NSF / GBS ファイルを選ぶ（タブで NSF / GBS を切り替え。検索欄・ABC インデックス・サイコロボタンあり）
2. 曲をクリックして再生（お気に入りは曲の ☆、または「お気に入り」タブ）
3. 画面右上の **「🎬 OpenPiano を開く」** を押して OpenPiano を開く

再生パネルでは再生／一時停止・停止・前へ／次へ・自動曲送り・シャッフル再生、テンポやキー、音量、ピアノ表現、音符整理、MIDI 出力などの設定を操作できます。

### Electron デスクトップ版（Windows のみ）

配布版のポータブル exe はダブルクリックで起動できます（Node.js 不要）。
ソースから起動する場合:

```powershell
cd nfs2midi
pnpm start          # または start-electron.bat
```

GUI サーバーと OpenPiano の MCP ブリッジを自動で起動します。OpenPiano は背面ウィンドウで表示され、透明な GUI の下に見えます。
設定は `%APPDATA%\nsf2openpiano\` に保存されます。

### CLI

```powershell
cd nfs2midi

# 曲1 を 30 秒分抽出して OpenPiano で再生
node nsf2openpiano.mjs --song 1 --seconds 30

# 抽出結果だけ確認（MCP に接続しない）
node nsf2openpiano.mjs --song 1 --seconds 30 --dry-run

# ループを自動検出して流しっぱなし再生
node nsf2openpiano.mjs --song 1 --loop
```

全オプションは [DEVELOPMENT.md](DEVELOPMENT.md) を参照してください。

## 機能

### 音源・フォーマット

- NSF（内蔵 APU ＋ VRC6 / FDS / N163 / MMC5）と GBS に対応。拡張音源のチャンネルを自動で追加します。
- 音量・抽出オプション・お気に入りはフォーマット別（NSF / GBS）に保存されます。

### 音符整理

- **2ch ディレイ除去**: 同じ旋律を遅らせて重ねるエコーを除去（拡張音源を含む全トーン系チャンネルのペアに対応）
- **減衰ディレイ除去**: 同一チャンネル内で少し遅れて小さい音量で弾き直される音符を除去（DQ4 曲4 など）
- **下降スイープ除去**: タムやバスドラ等の短い下降連続音を除去
- **微小音符の融合 / 同音再アタック・音量上昇の分割**: 再トリガーや音量変化による同音の分割・融合を調整
- 各項目は GUI のチェック、CLI オプション、API から個別に ON/OFF できます。

### ピアノ表現

- piano-velocity による自動強弱（`ppp`〜`fff`）、強弱コントラスト、アタック揺らぎ（ヒューマナイズ）
- サスティンペダル（任意）

### ループ再生・曲送り

- NSF / GBS のループを自動検出し、イントロ + ループ本体を連結してシームレスに再生
- 自動曲送り、シャッフル再生、効果音系（10 秒以下）のスキップ、フェードアウト

### GUI

- ファイル一覧・検索・お気に入り、曲のホバープレビュー
- 縦型（落下式）／横型のピアノロール（拡大ポップアップ、クリックでシーク）
- 原曲（NSF / GBS）の再生（キー変更対応、位置合わせ）
- MIDI エクスポート（設定でボタン表示を切り替え）
- GUI 透過、OpenPiano の背面表示（内蔵ビューア / 背面ウィンドウ）
- 設定ダイアログ（OpenPiano URL、MCP 接続方法、MIDI 出力、ライセンス表示）

## ドキュメント

- [DEVELOPMENT.md](DEVELOPMENT.md) — 詳細仕様・全オプション・抽出の仕組み・ファイル構成・制限・注意点
- [HISTORY.md](HISTORY.md) — 更新履歴
- [nfs2midi/THIRD-PARTY-NOTICES.md](nfs2midi/THIRD-PARTY-NOTICES.md) — 同梱ライブラリ・アセットのライセンス
