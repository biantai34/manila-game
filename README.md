# 馬尼拉 MANILA（Web 多人桌遊）

經典桌遊《MANILA》網頁多人互動版，支援真人同桌對戰、內建規則電腦 AI 補位，以及免 iframe 的原生單檔嵌入（`/muse-space.html`）。

## 規則參考

原版桌遊規則的整理與判讀依據見 [`docs/RULES.md`](docs/RULES.md)，為本專案規則實作的最初參考源頭；實作若刻意偏離原版，應另行記錄偏離項目與理由。

## 技術架構
- **零外部依賴**：使用 Node.js 22+ 內建 `http` 與 `node:sqlite`（無需 `npm install`）。
- **核心目錄**：
  - `server/game-engine.js`：經典版《MANILA》完整狀態機與規則邏輯（港務長競標、9 步配船、3 次擲骰、擺放棋子、領航員、海盜、保險、黑市股價與結算）。
  - `server/bot.js`：內建規則型電腦 AI。
  - `server/index.js`：HTTP API、Long-Polling、IP 限流與 `/muse-space.html` 打包端點。
  - `server/crypto.js`：每回合 Commit-Reveal 公平擲骰與 `seatToken` 雜湊驗證。
  - `server/db.js`：SQLite 狀態持久化。
  - `public/`：前端互動棋盤（`index.html`、`styles.css`、`app.js`）與手繪海灣插畫（`assets/`）。
  - `test/game.test.js`：自動化測試（含 1 真人 + 3 電腦 AI 完整對局與 Commit-Reveal 驗證）。

## 本機啟動與測試

需要 **Node.js 22+**。

```bash
# 執行自動化測試
npm test

# 本機啟動（預設埠 3456）
npm start
```

### 選用環境變數
- `PORT`：監聽埠號（預設 `3456`）
- `HOST`：監聽位址（預設 `127.0.0.1`）
- `MANILA_HOST_PASSCODE`：設定後，開新牌桌（`POST /api/rooms`）需輸入此通行碼；未設定則開放自由開桌。
- `MANILA_DB_PATH`：SQLite 檔案路徑（預設 `data/manila.sqlite`）
