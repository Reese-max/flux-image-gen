# #23 一次性標記與 FLUX.2 局部改圖

**建議 `NEEDS_OWNER_DECISION`。目前判斷 DEFER，維持精確文字提示；僅在 owner 核准後做有上限的同模型對照。** 目前證據只支持傳輸相容。若現行提示已足夠、或標記被畫進成品，就結束這個方向。

## 合併與 repo 現況

基準 `main@11e9cb828b43ed2ef6b738e35c5cb5124f43cd36`。Issue 所列分支已由 PR #57 合併，增加提示預設、參考圖調序、強度、保留項及比較。PR #50 強化 multipart；兩者沒有實證視覺標記能降低歧義。 [PR #57](https://github.com/Reese-max/flux-image-gen/pull/57) [PR #50](https://github.com/Reese-max/flux-image-gen/pull/50)

- `app/static/image-edit.js:153–198` 把依序的角色說明寫進文字 prompt，送 `prompt`＋`images`＋選擇性 Turnstile token。沒有 region、mask 等欄位。:444–468 會縮圖及重新編碼，框的可辨性須以實際送出的圖觀測。
- `cloudflare/src/index.js:495–607` 依序檢查限流、body、moderation、Turnstile 與圖數才呼叫 provider。:608–617 記 provider/model、耗時及圖數。`cloudflare/src/image.js:823–874` 驗 1–4 張、單檔上限、可讀尺寸嚴格小於 512×512，再送 `prompt` 與 `input_image_0..3`。四張已滿時應明確提示，人工同意才可換圖。
- `app/static/image-edit.js:241–257,1011–1028` 對參考圖做原稿／送出雜湊，成功後交給歷史事件。若將來接受試驗成品，允許的 prompt、標記雜湊與不公開素材 bytes 需逐欄驗證。`docs/release-acceptance-checklist.md:92` 約束未完成的局部編輯入口。

## 外部來源（2026-12-02 查閱）

- ChatGPT Images 2.5（2026-09-08）仍列局部評論、精準與跨輪編輯及 Sketch 參考。Adobe 台灣文件現標題為「使用『標記』編輯影像」，說明文字與自由繪圖／選取標記。Google Pics（2026-09-01）顯示相鄰的物件隔離與圖中文字編輯。這些各自的產品機制未證明本 repo 模型表現。 [OpenAI](https://openai.com/index/introducing-chatgpt-images-2-5/) [Adobe Markup](https://helpx.adobe.com/tw/firefly/web/work-with-images/edit-images/use-ai-markup.html) [Google Pics](https://blog.google/products-and-platforms/products/workspace/google-pics/)
- Cloudflare 4B 模型與 2026-01-15 公告確認多參考圖和按索引描述參考。適合用固定公告代替滾動 changelog。舊 Stable Diffusion v1.5 Beta 曾有 `mask`。Cloudflare 公告 2026-11-20 起停止回應，文件列 HTTP 410／5028；仍保留的 schema 只證明歷史能力。4B 文件未提供硬遮罩或框外像素保持合約。 [4B 文件](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-4b/) [Workers AI changelog](https://developers.cloudflare.com/changelog/product/workers-ai/) [4B 公告](https://developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/) [Inpainting](https://developers.cloudflare.com/workers-ai/models/stable-diffusion-v1-5-inpainting/) [退役公告](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/)

## 離線重播

```sh
node docs/research/issue-23-markup-probe.mjs
```

需要 Node 22.2 以上。腳本生成 3 組 192×144 圖及 UTF-8 原始 JSON 到 `output/research-23/`。每組 A 為原圖＋精確文字，設為微調並保留構圖及色盤；B 加一張有洋紅框的同圖，prompt 和 A 逐字一致。C 對第二張圖採 general 模式預設的「風格」角色，觀察角色說明如何改變 prompt。各組直接送合成小圖，瀏覽器的高解析縮圖與框線可辨性待測。使用既有前端 helper、Worker handler 和離線 `AI.run`，逐筆斷言 HTTP 200、內外 multipart 欄位及順序、模型及 bytes；development 測試環境不送真 Turnstile。Mock 原樣回傳 fixture。JSON 的 mock usage 是本機合成事件和估算值。真實 target、non-target、重試、成效、延遲與成本均未測。 [腳本](issue-23-markup-probe.mjs) [原始輸出](issue-23-markup-result.json) [合成圖](issue-23-fixtures/)

| Fixture | 要評分的目標 | 要評分的非目標 |
|---|---|---|
| recolor | 左藍方塊改橘，邊界與座標保留 | 另兩塊及背景 |
| move | 中間紅塊上移 40 px，清除原位；ROI 包起點及終點 | 左右紅塊及背景 |
| local | 右下青色標籤改綠 | 左上標籤、藍板其餘區及背景 |

## Owner 決策及下一輪門檻

1. Owner 若無重複局部改圖失敗的證據，保留現有精確位置／保留條件範例。把文字優化當對照，才不會把提示改善算給標記。
2. 若有失敗且核准額度，由維護者以隔離、等效保護環境做 3 組 fixture 的 A/B 各 3 次（最多 18 次），交錯順序，同路徑、模型、原稿、逐字相同 prompt。記開始／結束、模型版本（若有）、request ID、prompt／SHA、原始成果、各固定回合與重試次數、用量與金額收據。產品角色變體 C 另定額度，避免混淆圖片與文字因素。
3. 兩位評分者盲判 target 成功、框是否進成品；分歧留原因。先檢查尺寸和對齊，再量 ROI 外 RGB 平均絕對誤差和超過預先同意閾值的比例，逐物件列錯位、變色或遺失。BUILD 草案為至少兩類 B 的成功數較 A 提高且沒有額外可見非目標破壞，9 次 B 均無可見框。僅一類改善採 NARROW 到該類；無改善、常見框污染或必須換模型時 REJECT／DEFER。附原圖、標記與輸出，分母與證據限制可複核。
4. 有可用類別才考慮僅一個本機預覽、送完可丟棄的標記入口。維持現有保護、額度與 provenance，驗證分享／R2／usage／備份的私有素材邊界。Owner 尚未授權功能，`auto_implementation=false`。

