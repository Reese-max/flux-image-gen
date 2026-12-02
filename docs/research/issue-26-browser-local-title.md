# #26 本機 Canvas 精準加繁體中文短標題

**建議 `NEEDS_OWNER_DECISION`，產品判斷 NARROW。** 保留單行短標題、少數固定位置、另存衍生 PNG 的方向。由 owner 以目標創作者實際的外部後製交接與使用頻率決定優先序。

## 合併與 repo 現況

研究基準 `main@11e9cb828b43ed2ef6b738e35c5cb5124f43cd36`。Issue 留言曾用 Pillow 繪字；PR #34 仍 OPEN，曾在 `dfadcf30` 重播 Chromium 下載與歷史，記錄頂層 `credentialStatus` 遺失。PR #39／#45 合併 provenance 與備份。PR #57 整合改圖工具，未提供加字入口。現版衍生圖須重驗。 [PR #34](https://github.com/Reese-max/flux-image-gen/pull/34) [PR #39](https://github.com/Reese-max/flux-image-gen/pull/39) [PR #45](https://github.com/Reese-max/flux-image-gen/pull/45) [PR #57](https://github.com/Reese-max/flux-image-gen/pull/57)

- `eval/product-test-prompts.json:245–270` 的「明日開幕」明列亂碼風險並建議後製。`docs/release-acceptance-checklist.md:92`、`docs/spec-coverage.md:99` 說明未接通加字入口不曝光。
- `app/static/history-wall.js:134–175` 可下載 data URL 轉出的 Blob，:836–897 的單筆 artwork 和備份匯出投影不同，本次以網站既有歷史下載及單筆匯出函式、備份序列化 helper 重播。`app/static/history-store.js:215–276,354–371,442–479,512–552` 保存圖片、父子版本及 provenance。
- `app/static/provenance.js:99–119,135–153,161–205` 有正式巢狀 `provenance.credential.status`，可表示 `unknown_after_transform`。`settings.mode` 只接受 generate／edit／regenerate，當前驗證依 edit 判定已轉換。若日後加入本機繪字，應明訂操作類型、憑證語意和 badge。 [現行憑證規格](../provenance.md)

## 外部來源（2026-12-02 查閱）

- Cloudflare 2026-09-02 公告與現行文件有 `.text()` raster、`.draw()` 和 `cf.image.draw[].text`。可指定自訂字型 URL（20 MB 上限），文字上限 1,000 字元／4,096×4,096，繁中覆蓋需另外驗。 [公告](https://developers.cloudflare.com/changelog/post/2026-09-02-images-binding-updates/) [Images binding](https://developers.cloudflare.com/images/optimization/binding/) [Draw overlays](https://developers.cloudflare.com/images/optimization/draw-overlays/)
- 2026-10-19 價格頁仍列 Free plan 每月 5,000 次 unique transformations，超出的新轉換回 9422，Free 不收超額費。2026-11-30 binding 文件明訂同一原圖與參數每個曆月計一次，重複呼叫不增加計量；每次未快取的呼叫仍有解碼與重編碼延遲。C 如日後核准，仍需保留當時帳戶用量與帳單證據。 [Images pricing](https://developers.cloudflare.com/images/pricing/) [Binding 計量與快取](https://developers.cloudflare.com/images/optimization/binding/#enable-caching)
- Google Pics 官方發表面向 Google AI Pro／Ultra，仍載有圖中改字、翻譯。Adobe Firefly Boards 的生成式文字編輯文件仍列清楚、水平 Latin 文字限制，排除非 Latin；套用會產生新影像。 [Google Pics](https://blog.google/products-and-platforms/products/workspace/google-pics/) [Adobe Generative Text Edit](https://helpx.adobe.com/firefly/web/create-mood-boards/firefly-boards/generative-text-edit.html)

## 離線 A/B/C 對照

```sh
node docs/research/issue-26-title-probe.mjs
```

需已安裝的專案 Chromium、Python Pillow、Noto Sans TC。可用 `RESEARCH_FONT` 和 `RESEARCH_PYTHON` 指向本機字型及既有解譯器。PNG 在 `output/research-26/`，相同背景分別交給 A/B。 [腳本](issue-26-title-probe.mjs) [原始輸出](issue-26-title-result.json) [原始 PNG](issue-26-output/)

| Fixture | 字串 | 尺寸 |
|---|---|---|
| 海報 | 明日開幕 | 480×600 |
| YouTube 縮圖 | 三分鐘看懂 | 640×360 |
| IG 圖 | 秋季限定 | 480×480 |

- A 把同一無字合成 PNG 讀到外部本機 Pillow 處理，另存一份 PNG。記錄 codepoint、輸出 SHA-256、尺寸、bytes 及腳本 raster 耗時。這是外部工具對照，真人下載、切換、匯入與操作時間尚未量。
- B 用 Canvas `fillText`、固定字型、40 px、固定座標。逐字比對傳入文字與匯出再解析的字串，確認每字有墨跡且跟缺字控制不同。錯一字及無字控制的 hash 都不同。以既有歷史下載函式觸發真實 browser download，下載與 Canvas bytes 相符。備份還原驗證圖片、版本與親本，重新載入後讀到 3 組標題父子與另外 1 組 C2PA 父子。協調者另逐張查看 A／B 的六張 PNG 並轉錄「明日開幕」「三分鐘看懂」「秋季限定」，皆與輸入相符。A 筆畫較細，兩渲染器結果的 SHA 各自記錄；真人雙盲逐字核對及多裝置可讀性待測。
- C 延後，B 已能處理最小短標題、下載及歷史接合。供應商、Images binding 呼叫與 transformation 均為 0。各 PNG hash 是本次 runtime 收據。

### 衍生圖來源

另用 repo fixture `tests/fixtures/provenance/C.jpg` 測目前本機 C2PA 檢查器。對照原 JPEG 的憑證與 Canvas PNG，原圖為 present_untrusted，Canvas PNG 無 manifest（absent）。沿既有 edit receipt 的轉換語意，驗證巢狀 `unknown_after_transform` 及親本 receipt SHA 可經現有備份序列化／正規化保留，verifyReceipt 會回 hash_verified 及 unknown_after_transform。舊 PR #34 的頂層欄位仍會被正規化捨棄。重開頁面後以既有歷史詳情顯示「轉換後未知／可能已剝除」，單筆 JSON 下載保留親本與同一狀態，私有 prompt 為 [private]。輸入欄位以未送往 provider、原件未重編碼的 fixture 帶入原始 hash 及狀態。實驗使用最小 DOM 與正式歷史函式。正式 finishing operation、完整產品手勢與伺服器分享頁仍需驗收。

## Owner 取捨與條件

- Owner 找目標創作者以同樣三組底圖做外部後製，記完成率、實際步數／耗時、雙人逐字校對及回存比例。低頻或主要需求為自由排版時，維持外部後製，候選採 REJECT。
- 若高頻且單行可涵蓋，維持 NARROW。維護者驗桌機及手機、鍵盤與觸控、三組逐字可讀性、PNG 下載及 reload、備份匯入、公用與本機匯出各自的 metadata、quota 拒寫保留前一版。含有憑證的 fixture 對照轉換後狀態與原稿 badge；驗證後才考慮 BUILD。
- B 若有字型或跨平台障礙，先測本機字型與固定位置；若仍不足且 owner 另核准帳號／用量，才在隔離環境測 C 的字型、尺寸、PNG bytes、延遲、計數與費用收據。`auto_implementation=false`。

