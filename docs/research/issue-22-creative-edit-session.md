# #22 多輪改圖的本機參考圖與版本

**建議 `NEEDS_OWNER_DECISION`。** 先決定是否值得為跨重新載入的多參考圖重用保留本機空間。若願意衡量此工作，最小範圍是 opt-in 本機 tray、從選定歷史圖取得原始資料、從既有版本開分支，以及保留前一張已採用作品。建議保留現有單輪「用結果再改」作為對照；同樣的三輪任務若已能順利完成，就停在現況。

## 合併與現況

研究基準為 `main@11e9cb828b43ed2ef6b738e35c5cb5124f43cd36`。PR #57 已合併 issue 所稱的舊分支，新增參考圖選序、比較結果、即時重用和提示詞預設。重用會把結果重新製成參考 Blob 並取代整個 `selected` 陣列，現有比較是本輪前後對照。PR #39／#45 合併來源憑證與備份，PR #50 加固改圖路由，三者皆未提供持久 tray 或專案生命週期。由於新舊流程已有重疊，應測「多張、從舊歷史作品、跨刷新」的增量價值。 [PR #57](https://github.com/Reese-max/flux-image-gen/pull/57) [PR #39](https://github.com/Reese-max/flux-image-gen/pull/39) [PR #45](https://github.com/Reese-max/flux-image-gen/pull/45) [PR #50](https://github.com/Reese-max/flux-image-gen/pull/50)

| 問題 | 目前證據 |
|---|---|
| 參考圖來源、角色、順序 | `app/static/image-edit.js:13` 定義四角色，:366 使用記憶體 `selected`，:478–539 支援改角色與順序，:153–196 把角色依序寫入 prompt 並逐張附上 bytes。:710–713 切角色／產品模式時會覆寫所有已選角色。例如 A 用於角色、B 用於構圖，切角色模式後兩筆都是角色。:873–893 的即時重用重設參考清單。 |
| 版本與來源 | `app/static/history-store.js:215–276` 正規化至 schema v2，保留 `sourceRecordId`、群組、版本號和正式的 provenance 欄位，未保留 session/reference IDs。:354–371 由指定親本另建版本。改圖成功路徑在 `app/static/image-edit.js:1013–1034` 送出標準 `/edit` 並發事件；`app/static/history-wall.js:1214–1245` 有共用歷史事件處理器（:1401 綁定）。`app/static/image-edit.js:236` 的改圖紀錄初始親本是空字串。若兩張參考都符合歷史輸出雜湊，處理器依歷史清單巡覽順序取第一筆，可能與使用者想選的親本不同；正式分支應傳明確親本 ID。 |
| 原稿與實際傳送 | `app/static/image-edit.js:444–475` 先縮圖，:241–246 可取原始與實際送出 SHA-256，`app/static/provenance.js:122–154` 已有輸入雜湊、來源紀錄、模型與 prompt 雜湊。需再固定角色／順序、派送參數及親本關係。雜湊提供可核對的輸入事實，模型重跑可能產生不同結果。 |
| 隱私與成本 | Worker `cloudflare/src/index.js:495–607` 先做 rate limit、body 大小、moderation、Turnstile、輸入檢查，再呼叫 AI；:608–617 記用量，`cloudflare/src/image.js:840–890` 送 FLUX.2 Klein multipart。托盤只在使用者明確送改圖時交付選定的參考圖，送出會重新傳輸 bytes。離線重用節省的是手動選檔及下載，供應商呼叫仍按既有政策計量。`cloudflare/wrangler.toml:84` 預設停用 gallery 寫入（`cloudflare/src/index.js:1388–1390`），既有分享讀取仍需覆核。`app/static/provenance.js:236–266` 的完整備份保留大多數正規化欄位，應避免把私有參考資料加進 output 後隨備份帶出；公開與本機匯出需各別驗證。 |

## 外部來源（2026-12-02 查閱）

- Midjourney 的 9 月 Alpha changelog 現轉到 Ghost 存取碼頁，原稱「同畫面全部 session edits」未能以該頁覆核。公開 Editor 文件確認 Create／Organize 有輕量 Edit 入口，另有 V8.X Edit Model，公開文件示範同一張圖的後續改圖結果會追加到 results panel。Modifying Your Creations 說明可用文字與參考圖。視為減少切換的產品例，原 issue 對同畫面完整 session 的主張保留待核。 [原 changelog](https://updates.midjourney.com/alpha-changelog-9-2-26/) [Editor](https://docs.midjourney.com/hc/en-us/articles/32764383466893-Editor) [Modifying Your Creations](https://docs.midjourney.com/hc/en-us/articles/33329329805581-Modifying-Your-Creations)
- Adobe 工作區總覽已更新為 2026-11-09，含專案與素材管理。生成頁有保留到檔案、沿用 prompt／參考／模型／尺寸等設定及 reusable element。Canva 的 Magic Layers 把平面圖轉成可編輯設計，官方仍列為共用每月高階 AI 額度；借鏡省去下載再上傳的交接。 [Adobe 總覽](https://helpx.adobe.com/es/firefly/web/unified-generation-and-editing-experience/generation-and-editing-experience-overview.html) [Adobe 生成與編輯](https://helpx.adobe.com/ph_fil/firefly/web/unified-generation-and-editing-experience/generate-and-edit-content.html) [Canva 整合](https://www.canva.com/newsroom/news/magic-layers-ai-assistants/) [Canva 額度](https://www.canva.com/magic-layers/)
- Mi-Ripple（2026-09-10 預印本）觀察反覆參考圖編輯可累積網格／顆粒，並示範部分案例可改善。Reddit 個案觀察在當時 Midjourney 的未編輯區域也劣化。兩者支持設計比較與回到親本，尚無本產品發生率。 [Mi-Ripple](https://arxiv.org/abs/2609.11317) [社群個案](https://www.reddit.com/r/midjourney/comments/1w2adon/midjourneys_new_editing_interface_reduces_overall/)
- Midjourney 月繳四檔為 US$10／30／60／120。Adobe 美國方案頁顯示 Standard US$9.99／2,000，Pro 原價 US$19.99／4,000，頁面另有時效優惠。原 issue 的價格是方案包裝訊號。 [Midjourney 方案](https://docs.midjourney.com/hc/en-us/articles/27870484040333-Comparing-Midjourney-Plans) [Adobe 頁面](https://www.adobe.com/products/firefly.html) [Adobe 美國方案](https://www.adobe.com/products/firefly/plans.html?akamaiLocale=us)
- 瀏覽器儲存規則依 origin、瀏覽器、可用磁碟與保留狀態變動。IndexedDB 適合存 Blob；可被回收、清除或因配額拒寫，UI 要把離線可用性視為可驗證狀態。 [MDN 儲存配額](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)

## 離線證據

使用研究專用瀏覽器頁面，資料皆合成。IndexedDB 保存 A／B 兩個 Blob，A 來自歷史紀錄，分別使用 `character`／`composition`；兩次改圖候選使用現有 history store 產生 C／D，D 仍從 A 分支。重新載入後再組第三次 multipart，記錄實際 bytes hash、角色順序以及原稿。在研究頁重讀 tray 後，於記憶體更換或拿掉 Blob，驗證 stale／missing 判斷的負對照，刪除研究 tray 後確認三筆 output 保留。送出計數為零。 [重播腳本](issue-22-session-probe.mjs) [原始輸出](issue-22-session-result.json)

```sh
node docs/research/issue-22-session-probe.mjs
```

本實驗涵蓋 Chromium IndexedDB、同 browser context 刷新及既有資料層；分支、狀態拒絕與清理由研究程式驅動。負對照為讀回後的資料變更，持久層損毀仍待測。直接組裝的 Blob 省略正式縮圖／重編碼，探針中的原稿與送出雜湊相同只屬這兩張合成圖。產品證據需獨立核對兩種雜湊。正式 UI 選檔次數、關閉瀏覽器後重啟、共用資產的清除、配額/中斷、公開分享與實際供應商尚待驗證。

## 窄範圍草案及驗收

| 條件 | 若選擇繼續，所需證據 |
|---|---|
| Versioned `ReferenceAsset`、`CreativeEditSession`、`EditSessionReceipt` | 各自 `schema_version: 1`。資產含 ID、來源（上傳／歷史）、本機 locator、SHA-256、MIME、尺寸、來源紀錄、釘選／最後使用時間與 availability。Session 保存可選名稱、1–4 筆有序資產 ID/角色、已採用版本、候選 IDs、時間與編輯模式。Receipt 保存親本 ID、實際傳送 SHA-256＋角色／順序、原稿 hash、送出的 prompt、模型／供應商／模式／尺寸、output record ID。缺任一必備項，標示輸入不完整。 |
| 既有歷史 → tray → 刷新，以及非最新版本分支、比較、採用、拒絕 | 維護者用隔離瀏覽器錄 `A → pin A → add B → C → branch A → D → reload → compare/reuse`，關閉並以獨立持久 profile 重新啟動，逐筆擷取親本和資產／送出雜湊。切換角色／產品模式時，先預覽角色建議，保留原選角色直到使用者接受。從 A 點選 C、D 的比較；Keep 才推進已採用版本；Reject 保留原稿。3 輪中每項外部參考最多一次檔案選擇，歷史 A 無手動下載再上傳。 |
| 遺失、變動、清除、回收 | 刪除 Blob、替換成不同 bytes、模擬 quota 及寫入中斷。缺圖回 `MISSING_REFERENCE`、雜湊變動回 `STALE_REFERENCE`，阻擋重播。移除參考與刪除 session 只回收已無 session 引用的複本；共享中和歷史 output 都保留。交易失敗維持原狀。記錄本機容量上限、可讀錯誤，區分同 origin、無痕與跨裝置預期。 |
| 沿用歷史、隱私 | 排除 reference bytes、local locator、原始檔名於分享、R2、備份公開版、一般 log、usage、prompt telemetry。維護者以合成標記檢查 request、分享 payload 和 R2 fixture；允許的 metadata 逐欄抽查。正式的本機 tray 仍需和 history quota 分別驗證。 |
| 失敗、保護、模型與成本 | 維護者先離線測 rate-limit／Turnstile／moderation 拒絕時 AI 呼叫為 0，再以 mock timeout+拒絕+缺圖證明已採用版本、有效 tray 不變。Owner 另行核准一組非敏感 Workers AI fixture，在隔離且使用等效保護環境測每次使用者送出最多一個呼叫、1–4 圖順序／雜湊、request ID、結果／錯誤與用量憑據，保留要比較的結果及已核准上限。 |

取捨由 owner 決定：目前未量到重複選檔發生率、使用者能否接受只在單裝置留資料、以及減少交接與多送 provider 請求的淨效益。可先由產品擁有者找目標創作者做同一套三輪任務，記重選／下載次數、成功完成、主動生成呼叫與刪除操作；達到上述任務門檻且隱私／失敗保護通過，再考慮最小範圍。既有 release 安全驗收優先，`auto_implementation=false`。

