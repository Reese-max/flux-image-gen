// AI 改圖前端：選圖 → canvas 縮到 <512 → 帶 prompt POST /edit（multipart，欄位
// 名 images 可重複）→ 顯示結果。純函式掛在 root.ImageEdit 供 node 測試；DOM 綁定
// 只在瀏覽器（存在 #editPanel）時執行。後端契約見 app/main.py 與 cloudflare/src/index.js。
//
// 功能對齊生成分頁：快速指令庫、修改幅度與保留項目、前後對比、用結果再改一次、
// 複製指令、失敗建議（重用 FailureAdvice）、歷史記錄（重用 imagegen:generated 事件）。
(function (root) {
  'use strict';

  var MAX_EDIT_IMAGES = 4;
  // 嚴格小於 512：FLUX.2 klein 每張輸入圖須 < 512x512。
  var MAX_EDIT_DIM = 511;
  var REFERENCE_ROLES = {
    character: '角色',
    product: '產品',
    style: '風格',
    composition: '構圖'
  };

  // 修改幅度：後端 /edit 只吃 prompt + images，強度只能靠指令措辭表達。
  var EDIT_STRENGTHS = {
    subtle: {
      label: '微調',
      hint: '只改指令指定的地方，其餘畫面盡量不動。',
      clause: '修改幅度：微調。只改動指令指定的部分，其餘構圖、色調與細節維持原樣。'
    },
    balanced: {
      label: '適中',
      hint: '依指令調整，同時維持原圖的整體構圖與氛圍。',
      clause: '修改幅度：適中。依指令調整，同時維持原圖的整體構圖與氛圍。'
    },
    bold: {
      label: '大改',
      hint: '可大幅重繪場景與風格，只保留主體與核心特徵。',
      clause: '修改幅度：大改。可大幅重繪場景與風格，只保留主體與核心特徵。'
    }
  };
  var DEFAULT_STRENGTH = 'balanced';
  // 由弱到強，順序即滑桿由左到右。
  var STRENGTH_ORDER = ['subtle', 'balanced', 'bold'];

  // 風格：值對齊生成分頁的 #promptStyle，同一份選項也餵給 /prompt/complete 與
  // /prompt/transform。auto＝維持原圖風格，不加任何句子。
  var STYLE_CLAUSES = {
    cute: '整體風格：可愛療癒的插畫感，線條柔和、色彩明亮。',
    cinematic: '整體風格：電影感光線與色調，戲劇性的明暗對比。',
    realistic: '整體風格：寫實攝影質感，自然光線與真實材質細節。',
    anime: '整體風格：日系動畫插畫風格，乾淨線條與鮮明色彩。',
    product: '整體風格：商業產品攝影質感，乾淨背景與精準打光。'
  };

  var KEEP_OPTIONS = {
    face: { label: '臉部', clause: '人物臉部特徵與表情' },
    text: { label: '文字 / Logo', clause: '畫面中的文字與 Logo 內容' },
    layout: { label: '構圖', clause: '原本的構圖與主體位置' },
    palette: { label: '配色', clause: '原本的主要配色' }
  };

  // 快速指令庫：對應生成分頁的「幫我想梗」，點一下帶入可再編輯，不消耗額度。
  var EDIT_PRESETS = {
    general: [
      { label: '換背景', text: '把背景換成乾淨的純色棚拍背景，主體邊緣保持銳利。' },
      { label: '去背白底', text: '把主體去背，背景改成純白，邊緣乾淨不留雜點。' },
      { label: '換光線', text: '把光線換成黃昏側逆光，加上溫暖的邊緣光。' },
      { label: '轉動漫風', text: '把畫面轉成日系動畫插畫風格，線條乾淨、色彩明亮。' },
      { label: '轉水彩', text: '轉成手繪水彩插畫風格，筆觸柔和、留白自然。' },
      { label: '加景深', text: '背景加上淺景深模糊，讓主體更突出。' },
      { label: '清雜物', text: '移除畫面中多餘的雜物與雜訊，保持自然不做作。' },
      { label: '換季節', text: '把場景換成下雪的冬天，光線轉冷但保留主體。' },
      { label: '換色系', text: '把整體色調換成低飽和的莫蘭迪色系。' },
      { label: '擴充畫面', text: '往左右延伸畫面內容，補出合理的背景，主體位置不變。' }
    ],
    character: [
      { label: '換場景', text: '讓角色改到咖啡廳窗邊看書，角色外觀保持一致。' },
      { label: '換服裝', text: '幫角色換上正式西裝，臉部與髮型維持一致。' },
      { label: '換表情', text: '把角色表情改成開心大笑，其他辨識特徵維持不變。' },
      { label: '換角度', text: '改成四分之三側面角度的半身構圖。' },
      { label: '三視圖', text: '做成角色設定用的正面、側面、背面三視圖。' },
      { label: '換畫風', text: '轉成水彩插畫風格，角色辨識特徵保持一致。' },
      { label: '加配件', text: '幫角色加上耳機與側背包，整體風格維持一致。' },
      { label: '大頭貼', text: '做成社群大頭貼用的正面半身特寫，背景乾淨。' }
    ],
    product: [
      { label: '白底電商', text: '做成白底電商主圖，商品置中、陰影自然。' },
      { label: '情境照', text: '把商品放進溫暖的居家情境，商品外觀維持不變。' },
      { label: '高級感', text: '重打光成高級精品廣告質感，背景簡潔。' },
      { label: '加倒影', text: '底部加上乾淨的鏡面倒影，商品比例不變。' },
      { label: '換角度', text: '改成 45 度俯角展示商品正面與側面細節。' },
      { label: '節慶版', text: '加入節慶佈景元素，商品本體與 Logo 不變。' },
      { label: '情境使用', text: '加入手持使用商品的情境，商品細節保持清楚。' },
      { label: '橫幅版', text: '重新排版成橫式廣告橫幅，左側留白可放標題。' }
    ]
  };

  // 等比縮到框內，只縮不放大；回傳整數寬高。
  function computeResizeDims(width, height, maxDim) {
    var w = Math.max(1, Math.floor(width));
    var h = Math.max(1, Math.floor(height));
    var cap = maxDim || MAX_EDIT_DIM;
    if (w <= cap && h <= cap) { return { width: w, height: h }; }
    var scale = cap / Math.max(w, h);
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale))
    };
  }

  // 驗證選圖數量，回傳 { ok, error }。
  function validateEditSelection(count) {
    if (!count || count < 1) { return { ok: false, error: '請至少選 1 張圖片' }; }
    if (count > MAX_EDIT_IMAGES) { return { ok: false, error: '最多只能上傳 ' + MAX_EDIT_IMAGES + ' 張圖片' }; }
    return { ok: true, error: '' };
  }

  function normalizeReferenceRole(role) {
    return REFERENCE_ROLES[role] ? role : 'style';
  }

  function normalizeStrength(value) {
    return EDIT_STRENGTHS[value] ? String(value) : DEFAULT_STRENGTH;
  }

  function normalizeStyle(value) {
    return STYLE_CLAUSES[value] ? String(value) : 'auto';
  }

  // 修改幅度是有序的三段，滑桿存 0/1/2；這裡是索引與 key 的單一換算來源。
  function strengthFromIndex(index) {
    return STRENGTH_ORDER[Number(index)] || DEFAULT_STRENGTH;
  }

  function strengthToIndex(value) {
    return STRENGTH_ORDER.indexOf(normalizeStrength(value));
  }

  // 去掉未知 key 與重複值，並固定成 KEEP_OPTIONS 的宣告順序，讓 prompt 可重現。
  function normalizeKeepList(value) {
    var picked = {};
    var result = [];
    (value && value.length ? Array.prototype.slice.call(value) : []).forEach(function (key) {
      if (KEEP_OPTIONS[key]) { picked[key] = true; }
    });
    Object.keys(KEEP_OPTIONS).forEach(function (key) {
      if (picked[key]) { result.push(key); }
    });
    return result;
  }

  function presetsForMode(mode) {
    return EDIT_PRESETS[mode] ? EDIT_PRESETS[mode] : EDIT_PRESETS.general;
  }

  function composeEditPrompt(prompt, references, options) {
    var cleanPrompt = String(prompt == null ? '' : prompt).replace(/\s+/g, ' ').trim();
    var opts = options || {};
    var mode = opts.mode ? String(opts.mode) : 'general';
    var parts = [];
    var roles = [];
    var keepClauses = [];
    (references || []).forEach(function (ref, index) {
      var role = normalizeReferenceRole(ref && ref.role);
      roles.push('image ' + index + ' = ' + REFERENCE_ROLES[role] + '參考');
    });
    if (roles.length) {
      parts.push('參考圖用途：' + roles.join('；') + '。');
    }
    if (mode === 'character') {
      parts.push('角色一致模式：保持角色的臉部輪廓、髮型、服裝與主要特徵，但允許姿勢與場景自然變化；不得改變核心角色身份。');
    } else if (mode === 'product') {
      parts.push('產品照模式：保持產品外觀、比例、Logo 位置與材質一致，避免改變商品設計。');
      if (opts.background) { parts.push('背景：' + opts.background + '。'); }
      if (opts.lighting) { parts.push('光線：' + opts.lighting + '。'); }
    }
    var styleClause = STYLE_CLAUSES[normalizeStyle(opts.style)];
    if (styleClause) { parts.push(styleClause); }
    parts.push(EDIT_STRENGTHS[normalizeStrength(opts.strength)].clause);
    normalizeKeepList(opts.keep).forEach(function (key) {
      keepClauses.push(KEEP_OPTIONS[key].clause);
    });
    if (keepClauses.length) {
      parts.push('務必保留：' + keepClauses.join('、') + '。');
    }
    if (cleanPrompt) { parts.push(cleanPrompt); }
    return parts.join(' ');
  }

  // 組出送到 /edit 的 FormData：prompt + 多個同名 images 欄位。
  function buildEditFormData(prompt, blobs, turnstileToken) {
    var fd = new FormData();
    fd.append('prompt', String(prompt == null ? '' : prompt));
    if (turnstileToken) {
      fd.append('turnstileToken', String(turnstileToken));
    }
    (blobs || []).forEach(function (blob, i) {
      fd.append('images', blob, 'input_image_' + i + '.png');
    });
    return fd;
  }

  // 把 /edit 回應映射成 { image, error, code, provider, model }：成功回圖，否則回後端
  // error 或通用 HTTP 訊息；code 供 FailureAdvice 給可執行建議。
  function mapEditResponse(ok, status, data) {
    var body = data || {};
    if (ok && body.image) {
      return {
        image: body.image,
        error: null,
        code: '',
        provider: typeof body.provider === 'string' ? body.provider : '',
        model: typeof body.model === 'string' ? body.model : ''
      };
    }
    return {
      image: null,
      error: body.error ? body.error : ('改圖失敗（HTTP ' + status + '）'),
      code: typeof body.code === 'string' && body.code ? body.code : 'unknown',
      provider: '',
      model: ''
    };
  }

  // 改圖結果 → 歷史記錄牆的 record（欄位對齊 history-store normalizeRecord）。
  // 打上「AI 改圖」標籤，歷史牆才分得出來源；steps/cfgScale 留空（/edit 沒有這些參數）。
  function buildEditRecord(image, userPrompt, providerPrompt, meta) {
    var info = meta || {};
    return {
      image: image,
      thumbnail: image,
      prompt: String(userPrompt == null ? '' : userPrompt),
      providerPrompt: String(providerPrompt == null ? '' : providerPrompt),
      model: 'edit',
      size: 'square',
      seed: 0,
      provider: typeof info.provider === 'string' ? info.provider : '',
      tags: ['AI 改圖'].concat(info.modeLabel ? [info.modeLabel] : []),
      sourceRecordId: '',
      mode: 'normal'
    };
  }

  function prepareProvenanceInput(original, submitted) {
    var api = root.ImageProvenance;
    return Promise.all([api.sha256(original), api.sha256(submitted), api.inspectCredentials(original)]).then(function (hashes) {
      return { original_sha256: hashes[0], submitted_sha256: hashes[1],
        credential_status: hashes[2].status, transform: 'resize_reencode' };
    });
  }

  function createHistoryRecord(data, prompt, inputs, meta) {
    var info = meta || {};
    var uiRecord = buildEditRecord(data.image, info.userPrompt == null ? prompt : info.userPrompt, prompt, info);
    return { id: root.crypto.randomUUID(), createdAt: new Date().toISOString(), image: data.image,
      prompt: uiRecord.prompt, providerPrompt: prompt, tags: uiRecord.tags, provider: data.provider || 'workers-ai',
      model: data.model || '@cf/black-forest-labs/flux-2-klein-4b', size: 'edit', seed: 0,
      providerProvenance: data.providerProvenance,
      width: data.width || 0, height: data.height || 0, mode: 'normal', operation: 'edit', provenanceInputs: inputs,
      sourceRecordId: info.sourceRecordId || '' };
  }

  var EDIT_PROVIDER_UNAVAILABLE_MESSAGE = '此環境尚未啟用 Workers AI 改圖；仍可先整理參考圖與指令，啟用後再送出。';

  // 只有健康檢查明確回報 workersAI=false 時才停用，避免網路錯誤或舊版後端造成誤判。
  function editAvailabilityFromHealth(data) {
    var providers = data && data.providers;
    if (providers && typeof providers === 'object' && typeof providers.workersAI === 'boolean') {
      return {
        available: providers.workersAI,
        message: providers.workersAI ? '' : EDIT_PROVIDER_UNAVAILABLE_MESSAGE
      };
    }
    if (data && Array.isArray(data.providerList)) {
      return {
        available: data.providerList.indexOf('workers-ai') !== -1,
        message: data.providerList.indexOf('workers-ai') !== -1 ? '' : EDIT_PROVIDER_UNAVAILABLE_MESSAGE
      };
    }
    return { available: null, message: '' };
  }

  root.ImageEdit = {
    MAX_EDIT_IMAGES: MAX_EDIT_IMAGES,
    MAX_EDIT_DIM: MAX_EDIT_DIM,
    EDIT_STRENGTHS: EDIT_STRENGTHS,
    STYLE_CLAUSES: STYLE_CLAUSES,
    KEEP_OPTIONS: KEEP_OPTIONS,
    EDIT_PRESETS: EDIT_PRESETS,
    computeResizeDims: computeResizeDims,
    validateEditSelection: validateEditSelection,
    normalizeReferenceRole: normalizeReferenceRole,
    normalizeStrength: normalizeStrength,
    normalizeStyle: normalizeStyle,
    STRENGTH_ORDER: STRENGTH_ORDER,
    strengthFromIndex: strengthFromIndex,
    strengthToIndex: strengthToIndex,
    normalizeKeepList: normalizeKeepList,
    presetsForMode: presetsForMode,
    composeEditPrompt: composeEditPrompt,
    buildEditFormData: buildEditFormData,
    buildEditRecord: buildEditRecord,
    mapEditResponse: mapEditResponse,
    prepareProvenanceInput: prepareProvenanceInput,
    createHistoryRecord: createHistoryRecord,
    editAvailabilityFromHealth: editAvailabilityFromHealth
  };

  // ---- 以下為瀏覽器 DOM 綁定，node 測試環境不執行 ----
  if (typeof document === 'undefined') { return; }
  var panel = document.getElementById('editPanel');
  if (!panel) { return; }

  function byId(id) { return document.getElementById(id); }

  var filesInput = byId('editFiles');
  var dropEl = byId('editDrop');
  var thumbs = byId('editThumbs');
  var promptEl = byId('editPrompt');
  var goBtn = byId('editGo');
  var dlLink = byId('editDl');
  var statusEl = byId('editStatus');
  var stage = byId('editStage');
  var previewBadge = byId('editPreviewBadge');
  var referenceCount = byId('editReferenceCount');
  var productControls = byId('editProductControls');
  var promptLabel = byId('editPromptLabel');
  var productBackground = byId('editProductBackground');
  var productLighting = byId('editProductLighting');
  var presetsEl = byId('editPresets');
  var keepEl = byId('editKeep');
  var strengthHint = byId('editStrengthHint');
  var strengthSlider = byId('editStrength');
  var strengthValue = byId('editStrengthValue');
  var strengthTrack = strengthSlider ? strengthSlider.closest('.segmented-slider') : null;
  var styleSelect = byId('editPromptStyle');
  var completeBtn = byId('editCompletePrompt');
  var transformBtn = byId('editTransformPrompt');
  var effectInput = byId('editEffectPrompt');
  var applyEffectBtn = byId('editApplyEffect');
  var compareBtn = byId('editCompare');
  var reuseBtn = byId('editReuse');
  var copyPromptBtn = byId('editCopyPrompt');
  var stateMeta = byId('editStateMeta');
  var modeMeta = byId('editModeMeta');
  var refMeta = byId('editRefMeta');
  var strengthMeta = byId('editStrengthMeta');
  var providerMeta = byId('editProviderMeta');

  var STAGE_PLACEHOLDER = '<div class="edit-empty-state edit-empty-compare"><div class="edit-empty-side"><span aria-hidden="true">▧</span><b>原圖</b><small>加入參考圖片</small></div><span class="edit-proof-line" aria-hidden="true"></span><div class="edit-empty-side"><span aria-hidden="true">✦</span><b>改圖結果</b><small>輸入指令並開始改圖</small></div></div>';
  function mountEditWorkbench() {
    var workspace = panel.closest('.edit-workspace');
    var preview = workspace && workspace.querySelector('.edit-preview-panel');
    var strip, head, details, detailCopy, modeGrid, modeSummary, settings, settingsHead, settingsText;
    var styleTag, editorTitle, previewTitle, previewKicker, intro, settingNodes;
    if (!workspace || !preview || !dropEl || !thumbs || document.getElementById('editReferenceStrip')) { return; }

    strip = document.createElement('section');
    strip.id = 'editReferenceStrip';
    strip.className = 'edit-reference-strip glass';
    strip.setAttribute('aria-label', '參考圖片工作區');
    head = document.createElement('div');
    head.className = 'edit-reference-head';
    head.innerHTML = '<div><span class="section-kicker">SOURCE IMAGE</span><h2>參考圖片</h2></div>';
    head.appendChild(referenceCount);
    strip.appendChild(head);
    strip.appendChild(dropEl);
    strip.appendChild(thumbs);

    details = document.createElement('details');
    details.className = 'edit-reference-details';
    details.innerHTML = '<summary>多圖角色與歷史參考圖說明</summary>';
    detailCopy = document.createElement('div');
    detailCopy.className = 'edit-reference-detail-copy';
    var storageCopy = panel.querySelector('.custom-ideas-copy');
    var roleCopy = byId('editRefRoleHint');
    if (storageCopy) { detailCopy.appendChild(storageCopy); }
    if (roleCopy) { detailCopy.appendChild(roleCopy); }
    if (detailCopy.childNodes.length) { details.appendChild(detailCopy); strip.appendChild(details); }

    modeGrid = panel.querySelector('.edit-mode-grid');
    if (modeGrid) {
      modeSummary = document.createElement('p');
      modeSummary.className = 'edit-mode-summary';
      modeSummary.id = 'editModeSummary';
      modeSummary.setAttribute('aria-live', 'polite');
      modeGrid.insertAdjacentElement('afterend', modeSummary);
      function updateModeSummary() {
        var selectedMode = modeGrid.querySelector('[aria-pressed="true"]') || modeGrid.querySelector('[data-edit-mode]');
        var description = selectedMode && selectedMode.querySelector('span');
        modeSummary.textContent = description ? description.textContent : '';
      }
      modeGrid.addEventListener('click', function (event) {
        if (event.target.closest('[data-edit-mode]')) { window.setTimeout(updateModeSummary, 0); }
      });
      updateModeSummary();
    }

    settings = document.createElement('details');
    settings.id = 'editCompactSettings';
    settings.className = 'edit-settings-details';
    settingsHead = document.createElement('summary');
    settingsHead.innerHTML = '<strong>改圖設定</strong><span id="editSettingsSummaryText">維持原風格 · 適中 · 保留構圖</span>';
    settingsText = settingsHead.querySelector('span');
    settings.appendChild(settingsHead);
    settingNodes = [panel.querySelector('.composer-options'), panel.querySelector('.segmented-field'), strengthHint, byId('editKeepHead'), keepEl];
    settingNodes.forEach(function (node) { if (node) { settings.appendChild(node); } });
    var promptControls = goBtn && goBtn.closest('.prompt-controls');
    var productControls = byId('editProductControls');
    var promptLabel = byId('editPromptLabel');
    var completePromptBtn = byId('editCompletePrompt');
    if (promptLabel && modeGrid && modeSummary) {
      var modeControls = document.createElement('div');
      modeControls.className = 'edit-mode-controls';
      modeControls.appendChild(modeGrid);
      modeControls.appendChild(modeSummary);
      promptLabel.insertAdjacentElement('beforebegin', modeControls);
    }
    var presetBlock = panel.querySelector('.edit-preset-block');
    if (productControls && promptLabel) { promptLabel.insertAdjacentElement('beforebegin', productControls); }
    if (promptControls && promptEl) {
      promptEl.insertAdjacentElement('afterend', promptControls);
      if (goBtn && completePromptBtn) { promptControls.insertBefore(goBtn, promptControls.firstChild); }
      promptControls.insertAdjacentElement('afterend', settings);
    } else if (promptEl) {
      promptEl.insertAdjacentElement('afterend', settings);
    }
    if (presetBlock && settings) {
      var optionalControls = document.createElement('div');
      optionalControls.className = 'edit-optional-controls';
      optionalControls.appendChild(presetBlock);
      settings.insertAdjacentElement('afterend', optionalControls);
    }

    function updateSettingsSummary() {
      var selectedStyle = styleSelect && styleSelect.options[styleSelect.selectedIndex] ? styleSelect.options[styleSelect.selectedIndex].textContent : '維持原風格';
      var selectedKeep = currentKeepList().map(function (key) { return KEEP_OPTIONS[key].label; });
      if (settingsText) { settingsText.textContent = selectedStyle + ' · ' + (strengthValue ? strengthValue.textContent : '適中') + (selectedKeep.length ? ' · 保留' + selectedKeep.join('、') : ''); }
    }
    panel.addEventListener('change', updateSettingsSummary);
    panel.addEventListener('input', updateSettingsSummary);
    updateSettingsSummary();

    editorTitle = panel.querySelector('.edit-panel-head h2');
    if (editorTitle) { editorTitle.textContent = '編輯指令'; }
    intro = panel.querySelector('.section-heading');
    if (intro) { intro.hidden = true; }
    previewTitle = preview.querySelector('.edit-preview-head h2');
    previewKicker = preview.querySelector('.edit-preview-head .section-kicker');
    if (previewTitle) { previewTitle.textContent = '原圖與結果校樣'; }
    if (previewKicker) { previewKicker.textContent = 'IMAGE PROOF'; previewKicker.hidden = true; }
    preview.classList.add('edit-proof-board');
    if (stage) { stage.innerHTML = STAGE_PLACEHOLDER; }
    var statusbar = byId('editStatusbar');
    if (statusbar) { statusbar.setAttribute('aria-label', '本次改圖狀態與設定'); }

    var panelHead = panel.querySelector('.edit-panel-head');
    if (panelHead) { panelHead.insertAdjacentElement('afterend', strip); }
    else { panel.insertBefore(strip, panel.firstChild); }
    workspace.insertBefore(preview, panel);
    workspace.classList.add('edit-workbench');
    styleTag = document.createElement('style');
    styleTag.id = 'editWorkbenchStyles';
    styleTag.textContent = [
      '#panel-edit .edit-workbench{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(380px,.8fr);grid-template-areas:"proof editor";gap:24px;align-items:start}',
      '#panel-edit #editReferenceStrip{min-width:0;margin:0;padding:12px 14px 8px;overflow:hidden;border:0;border-radius:0;background:transparent;box-shadow:none}',
      '#panel-edit #editPanel{grid-area:editor;min-width:0;overflow:visible}',
      '.edit-workbench .edit-proof-board{grid-area:proof;min-width:0;min-height:0}',
      '#panel-edit .edit-reference-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 9px}',
      '#panel-edit .edit-reference-head h2{font-size:18px;margin:3px 0 0}',
      '#panel-edit #editDrop{min-height:44px;margin:0 0 6px;padding:7px 10px;gap:8px;flex-direction:row;justify-content:flex-start;text-align:left}',
      '#panel-edit #editDrop .edit-drop-icon{width:28px;height:28px}',
      '#panel-edit #editDrop .edit-drop-text{font-size:13px}',
      '#panel-edit #editThumbs{margin:0 0 6px}',
      '#panel-edit .edit-thumb img{object-fit:contain;background:var(--surface-2)}',
      '#panel-edit .edit-reference-details{font-size:13px;color:var(--muted)}',
      '#panel-edit .edit-reference-details summary{min-height:44px;display:flex;align-items:center;cursor:pointer}',
      '#panel-edit .edit-reference-detail-copy{padding:0 2px 6px}',
      '#panel-edit .edit-reference-detail-copy p{margin:4px 0;line-height:1.5}',
      '#panel-edit .edit-panel-head{min-height:48px;padding:8px 14px}',
      '#panel-edit .edit-panel-head .section-kicker,#panel-edit .edit-reference-head .section-kicker{display:none}',
      '#panel-edit .edit-panel-body,#panel-edit .prompt-tool{min-width:0;width:100%;box-sizing:border-box}#panel-edit .prompt-tool{grid-template-columns:minmax(0,1fr)}#panel-edit .prompt-tool>*{min-width:0;max-width:100%}',
      '#panel-edit .edit-panel-body{padding:8px 14px 14px}',
      '#panel-edit .edit-availability-status.done{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
      '#panel-edit .edit-mode-controls{margin:0 0 10px}',
      '#panel-edit .edit-optional-controls{margin:12px 0 0;padding-top:12px;border-top:1px solid var(--line)}',
      '#panel-edit .prompt-controls{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center}#panel-edit #editGo{grid-column:1;grid-row:1;min-height:48px}#panel-edit #editCompletePrompt{grid-column:2;grid-row:1;min-height:44px;border-color:transparent;background:transparent;color:var(--muted);font-size:13px;padding-inline:8px}',
      '#panel-edit .section-heading[hidden]{display:none}',
      '#panel-edit .edit-mode-grid{display:grid;width:100%;max-width:100%;min-width:0;box-sizing:border-box;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:0}',
      '#panel-edit .edit-mode-card{min-width:0;min-height:44px;padding:4px 3px;gap:3px;justify-items:center;text-align:center}',
      '#panel-edit .edit-mode-card i{font-size:15px}',
      '#panel-edit .edit-mode-card strong{font-size:12px;line-height:1.25}',
      '#panel-edit .edit-mode-card span{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
      '#panel-edit .edit-mode-summary{min-height:20px;margin:5px 0 8px;color:var(--muted);font-size:13px;line-height:1.4}',
      '#panel-edit .edit-preset-block{margin:4px 0 4px}',
      '#panel-edit .edit-preset-head{align-items:flex-start;flex-direction:column;gap:2px}',
      '#panel-edit .edit-presets{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:7px;overflow:visible;padding:2px 0 7px}',
      '#panel-edit .edit-presets>*{min-width:0;min-height:44px;padding:5px 4px;font-size:12px;line-height:1.25;white-space:normal}',
      '#panel-edit #editPrompt{min-height:72px;padding:11px;border:1px solid var(--line-2);border-radius:10px;background:var(--surface);color:var(--text)}',
      '#panel-edit #editPrompt:focus{border-color:var(--accent);outline:2px solid color-mix(in srgb,var(--accent) 22%,transparent);outline-offset:1px}',
      '#panel-edit .edit-settings-details{margin:8px 0 10px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2)}',
      '#panel-edit .edit-settings-details>summary{min-height:48px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;cursor:pointer;list-style:none}',
      '#panel-edit .edit-settings-details>summary::-webkit-details-marker{display:none}',
      '#panel-edit .edit-settings-details>summary strong{color:var(--text)}',
      '#panel-edit .edit-settings-details>summary span{color:var(--muted);font-size:12px;text-align:right}',
      '#panel-edit .edit-settings-details[open]{padding:0 9px 9px}',
      '#panel-edit .edit-settings-details[open]>summary{margin:0 -9px 8px;border-bottom:1px solid var(--line)}',
      '#panel-edit .edit-settings-details .field{margin:8px 0}',
      '.edit-workbench .edit-proof-board .edit-preview-head{min-height:56px;padding:10px 14px}',
      '.edit-workbench .edit-proof-board .edit-stage{min-height:360px;height:clamp(360px,36vw,520px);display:flex;align-items:center;justify-content:center;padding:14px;background:var(--surface)}',
      '.edit-workbench .edit-empty-compare{box-sizing:border-box;width:100%;max-width:1000px;min-height:330px;padding:10px;display:grid;grid-template-columns:minmax(0,1fr) 18px minmax(0,1fr);align-items:stretch;justify-items:stretch;gap:10px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}',
      '.edit-workbench .edit-empty-side{min-height:290px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;border:1px dashed var(--line-2);border-radius:6px;background:var(--surface-2);color:var(--muted)}',
      '.edit-workbench .edit-empty-side>span{font-size:27px;color:var(--accent)}.edit-workbench .edit-empty-side b{font-size:15px;color:var(--text)}.edit-workbench .edit-empty-side small{font-size:13px}',
      '.edit-workbench .edit-empty-side:has(.edit-empty-source-image){position:relative;overflow:hidden;border-style:solid;background:#e7dfd4}',
      '.edit-workbench .edit-empty-source-image{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
      '.edit-workbench .edit-empty-source-label{position:absolute;top:8px;left:8px;padding:4px 8px;border-radius:6px;background:rgba(59,50,41,.84);color:#fff!important;font-size:12px!important}',
      '.edit-workbench .edit-proof-line{width:2px;height:72px;align-self:center;background:var(--accent);border-radius:2px}',
      '.edit-workbench .edit-proof-board .edit-statusbar{min-height:44px;padding:8px 14px;flex-wrap:wrap}',
      '#panel-edit .edit-preview-actions{padding:9px 12px;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}',
      '#panel-edit .edit-preview-actions>*{min-height:44px}',
      '@media(max-width:980px){#panel-edit .edit-workbench{grid-template-columns:minmax(0,1fr);grid-template-areas:"editor" "proof";gap:11px}#panel-edit #editPanel{position:static}.edit-workbench .edit-proof-board .edit-stage{height:auto;min-height:290px}.edit-workbench .edit-empty-compare{min-height:230px}.edit-workbench .edit-empty-side{min-height:180px}}',
      '@media(max-width:360px){#panel-edit .edit-presets{grid-template-columns:repeat(4,minmax(0,1fr));gap:5px}#panel-edit .edit-presets>*{font-size:11px;padding-inline:2px}}',
      '@media(max-width:420px){#panel-edit #editReferenceStrip{padding:12px 11px 8px}#panel-edit .edit-panel-head{padding:9px 11px}#panel-edit .edit-panel-body{padding:7px 11px 11px}#panel-edit .edit-mode-grid{gap:4px}#panel-edit .edit-mode-card{min-height:52px;padding:6px 2px}#panel-edit .edit-mode-card strong{font-size:11px}.edit-workbench .edit-proof-board .edit-stage{min-height:240px;padding:9px}.edit-workbench .edit-empty-compare{min-height:205px;gap:5px;padding:7px}.edit-workbench .edit-empty-side{min-height:165px}.edit-workbench .edit-empty-side small{font-size:12px;text-align:center}#panel-edit .edit-preview-actions{padding:8px 9px;gap:6px}#panel-edit .edit-preview-actions>*{font-size:13px;padding-inline:5px}}',
      '@media(prefers-reduced-motion:reduce){#panel-edit .edit-presets{scroll-behavior:auto}}'
    ].join('\n');
    document.head.appendChild(styleTag);
    if (styleSelect) { styleSelect.addEventListener('change', updateSettingsSummary); }
    if (strengthSlider) { strengthSlider.addEventListener('input', updateSettingsSummary); }
    if (keepEl) { keepEl.addEventListener('click', updateSettingsSummary); }
  }
  var PROVIDER_HINT = '輸入圖片會在瀏覽器中先縮小後送出';
  var EDIT_MODE_COPY = {
    general: {
      label: '改圖指令',
      title: '一般改圖',
      placeholder: '例如：把背景換成雨夜街道，保留主體構圖與色彩層次。'
    },
    character: {
      label: '角色變化指令',
      title: '角色一致',
      placeholder: '例如：保持角色臉部、髮型與服裝特徵，改成在咖啡廳看書。'
    },
    product: {
      label: '產品攝影指令',
      title: '產品照',
      placeholder: '例如：保持產品外觀一致，製作適合電商首頁的高級棚拍主圖。'
    }
  };

  var selected = []; // { blob, url, name, role }
  var editMode = 'general';
  var editStrength = DEFAULT_STRENGTH;
  var keepFlags = {};
  var editInFlight = false;
  var providerAvailable = null;
  var healthReady = false;
  var restoringHistoryReferences = false;
  var historyReferenceKey = 'imggen.editHistoryReferences.v1';
  var lastResult = null;   // { image, prompt, providerPrompt, beforeUrl }
  var compareOn = false;

  function setStatus(msg, kind) {
    statusEl.textContent = msg || '';
    statusEl.className = 'status edit-availability-status' + (kind ? ' ' + kind : '');
    if (kind === 'warn') { toast(msg, kind); }
  }

  // 成功訊息在狀態列是藏起來的，警告在手機常被縮圖擠到畫面外：另用提示框讓人看到。
  function toast(msg, kind) {
    if (root.ImageGenApp) { root.ImageGenApp.showToast(msg, kind); }
  }

  // 不在畫面內才捲過去；躲在浮動的「開始改圖」後面也算看不到。
  function reveal(node, block) {
    var box = node.getBoundingClientRect();
    var bottom = goBtn.classList.contains('is-floating') ? goBtn.getBoundingClientRect().top : root.innerHeight;
    if (box.top >= 0 && box.bottom <= bottom) { return; }
    node.scrollIntoView({ behavior: root.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: block });
  }

  // 送出與結束時把結果帶進畫面（做法同生成分頁的 revealResultStage）：單欄時它在按鈕下方；
  // 兩欄時編輯區很長也會看不到，露出不到一半才捲。
  function revealResult() {
    var box = stage.getBoundingClientRect();
    var shown = Math.min(box.bottom, root.innerHeight) - Math.max(box.top, 0);
    if (root.matchMedia('(max-width: 980px)').matches || shown < (box.bottom - box.top) / 2) {
      reveal(stage.closest('.edit-preview-panel') || stage, 'start');
    }
  }

  function setPreviewState(state, label) {
    if (previewBadge) {
      previewBadge.setAttribute('data-state', state || 'idle');
      previewBadge.innerHTML = '<i aria-hidden="true"></i>' + (label || '等待執行');
    }
    if (stateMeta) { stateMeta.textContent = label || '待命'; }
  }

  function updateMeta() {
    if (modeMeta) { modeMeta.textContent = EDIT_MODE_COPY[editMode].title; }
    if (refMeta) { refMeta.textContent = String(selected.length) + ' 張參考圖'; }
    if (strengthMeta) { strengthMeta.textContent = EDIT_STRENGTHS[editStrength].label; }
  }

  function updateGoButton() {
    var disabled = editInFlight || !healthReady || restoringHistoryReferences || providerAvailable === false;
    goBtn.disabled = disabled;
    goBtn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  }

  function applyHealth(data) {
    var availability = editAvailabilityFromHealth(data);
    providerAvailable = availability.available;
    healthReady = true;
    updateGoButton();
    if (providerAvailable === false) {
      setStatus(availability.message, 'fail');
      setPreviewState('error', '服務不可用');
    } else if (statusEl.textContent === EDIT_PROVIDER_UNAVAILABLE_MESSAGE) {
      setStatus('', '');
      setPreviewState('idle', '等待執行');
    }
  }

  root.ImageEdit.applyHealth = applyHealth;

  function setResultActionsEnabled(enabled) {
    [compareBtn, reuseBtn].forEach(function (button) {
      if (!button) { return; }
      button.disabled = !enabled;
    });
  }

  // 清掉上一張結果並停用下載連結，避免失敗時仍殘留舊圖/可下載舊圖。
  function resetResult() {
    stage.innerHTML = STAGE_PLACEHOLDER;
    renderSourcePreview();
    stage.classList.remove('has-failure-advice');
    setPreviewState('idle', '等待執行');
    if (dlLink && dlLink._blobUrl) {
      try { URL.revokeObjectURL(dlLink._blobUrl); } catch (_) {}
      dlLink._blobUrl = null;
    }
    dlLink.classList.add('is-disabled');
    dlLink.setAttribute('aria-disabled', 'true');
    dlLink.removeAttribute('href');
    if (lastResult && lastResult.beforeUrl) { URL.revokeObjectURL(lastResult.beforeUrl); }
    lastResult = null;
    compareOn = false;
    if (compareBtn) { compareBtn.setAttribute('aria-pressed', 'false'); }
    setResultActionsEnabled(false);
    if (providerMeta) { providerMeta.textContent = PROVIDER_HINT; }
  }

  // 讀檔 → 縮圖 → 回傳 PNG Blob。File 與 Blob 都可以（createObjectURL 兩者都吃），
  // 所以「用結果再改一次」可以直接把結果 Blob 丟進來重用同一條縮圖路徑。
  function resizeFileToBlob(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var dims = computeResizeDims(img.naturalWidth || img.width, img.naturalHeight || img.height, MAX_EDIT_DIM);
          var canvas = document.createElement('canvas');
          canvas.width = dims.width;
          canvas.height = dims.height;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, dims.width, dims.height);
          URL.revokeObjectURL(url);
          canvas.toBlob(function (blob) {
            if (blob) { resolve(blob); } else { reject(new Error('canvas toBlob 失敗')); }
          }, 'image/png');
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('無法讀取圖片')); };
      img.src = url;
    });
  }

  function prepareReference(file) {
    return resizeFileToBlob(file).then(function (blob) {
      return prepareProvenanceInput(file, blob).then(function (input) {
        return { blob: blob, provenanceInput: input };
      });
    });
  }

  function recordImage(records, recordId) {
    var record = root.ImageHistoryStore.findRecordById(records, recordId);
    return root.ImageProvenance.localOriginalImage(record);
  }

  function prepareHistoryReference(entry) {
    var records = root.ImageHistoryStore.loadRecords();
    var image = recordImage(records, entry.recordId);
    function unavailable(code) {
      return { recordId: entry.recordId, role: entry.role, originalSha256: entry.originalSha256, error: code };
    }
    if (!image) { return Promise.resolve(unavailable('MISSING_REFERENCE')); }
    return Promise.resolve().then(function () {
      return prepareReference(root.ImageProvenance.imageBlob(image));
    }).then(function (reference) {
      var hash = reference.provenanceInput.original_sha256;
      if (entry.originalSha256 && entry.originalSha256 !== hash) { return unavailable('STALE_REFERENCE'); }
      return { recordId: entry.recordId, role: entry.role, originalSha256: hash, sourceImage: image,
        blob: reference.blob, provenanceInput: reference.provenanceInput, url: URL.createObjectURL(reference.blob) };
    }).catch(function () { return unavailable('MISSING_REFERENCE'); });
  }

  function saveHistoryReferences() {
    var entries = selected.filter(function (item) { return item.recordId; }).map(function (item) {
      return { recordId: item.recordId, role: item.role, originalSha256: item.originalSha256 };
    });
    try {
      if (entries.length) { root.sessionStorage.setItem(historyReferenceKey, JSON.stringify(entries)); }
      else { root.sessionStorage.removeItem(historyReferenceKey); }
      return true;
    } catch (_) {
      if (entries.length) { setStatus('無法保存此分頁的歷史參考圖，重新整理前請先完成改圖。', 'fail'); }
      return false;
    }
  }

  function restoreHistoryReferences() {
    var entries;
    try { entries = JSON.parse(root.sessionStorage.getItem(historyReferenceKey)); } catch (_) { return Promise.resolve(); }
    if (!Array.isArray(entries) || !root.ImageHistoryStore) { return Promise.resolve(); }
    entries = entries.filter(function (entry) {
      return entry && typeof entry.recordId === 'string' && entry.recordId &&
        /^[a-f0-9]{64}$/.test(entry.originalSha256);
    }).slice(0, MAX_EDIT_IMAGES);
    if (!entries.length) { return Promise.resolve(); }
    restoringHistoryReferences = true;
    updateGoButton();
    return Promise.all(entries.map(function (entry) {
      return prepareHistoryReference({ recordId: entry.recordId, originalSha256: entry.originalSha256,
        role: normalizeReferenceRole(entry.role) });
    })).then(function (restored) {
      selected = restored;
      renderThumbs();
    }).catch(function () { setStatus('無法還原歷史參考圖，請重新整理後再試。', 'fail'); }).then(function () {
      restoringHistoryReferences = false;
      updateGoButton();
    });
  }

  function renderSourcePreview() {
    var emptyCompare = stage && stage.querySelector('.edit-empty-compare');
    var sourceSide = emptyCompare && emptyCompare.querySelector('.edit-empty-side');
    if (sourceSide) {
      if (selected.length && selected[0].url) {
        var sourceImage = document.createElement('img');
        var sourceLabel = document.createElement('b');
        sourceImage.src = selected[0].url;
        sourceImage.alt = '第一張參考圖片預覽';
        sourceImage.className = 'edit-empty-source-image';
        sourceLabel.className = 'edit-empty-source-label';
        sourceLabel.textContent = '原圖';
        sourceSide.textContent = '';
        sourceSide.appendChild(sourceImage);
        sourceSide.appendChild(sourceLabel);
      } else {
        sourceSide.innerHTML = '<span aria-hidden="true">▧</span><b>原圖</b><small>加入參考圖片</small>';
      }
    }
  }

  function renderThumbs() {
    thumbs.innerHTML = '';
    selected.forEach(function (item, index) {
      var wrap = document.createElement('div');
      wrap.className = 'edit-thumb';
      var im = document.createElement('img');
      if (item.url) { im.src = item.url; }
      im.alt = '第 ' + (index + 1) + ' 張';
      var tag = document.createElement('span');
      tag.className = 'edit-thumb-tag';
      tag.textContent = item.error || ('第 ' + (index + 1) + ' 張');
      var role = document.createElement('select');
      role.className = 'edit-thumb-role';
      role.setAttribute('aria-label', '設定第 ' + (index + 1) + ' 張的參考用途');
      Object.keys(REFERENCE_ROLES).forEach(function (key) {
        var option = document.createElement('option');
        option.value = key;
        option.textContent = REFERENCE_ROLES[key];
        role.appendChild(option);
      });
      role.value = normalizeReferenceRole(item.role);
      role.addEventListener('change', function () {
        item.role = normalizeReferenceRole(role.value);
        if (item.recordId) { saveHistoryReferences(); }
      });
      var moveUp = document.createElement('button');
      moveUp.type = 'button';
      moveUp.className = 'edit-thumb-move edit-thumb-up';
      moveUp.setAttribute('aria-label', '將 image ' + index + ' 往前排序');
      moveUp.textContent = '↑';
      moveUp.disabled = index === 0;
      moveUp.addEventListener('click', function () {
        var tmp;
        if (index <= 0) { return; }
        tmp = selected[index - 1];
        selected[index - 1] = selected[index];
        selected[index] = tmp;
        saveHistoryReferences();
        renderThumbs();
      });
      var moveDown = document.createElement('button');
      moveDown.type = 'button';
      moveDown.className = 'edit-thumb-move edit-thumb-down';
      moveDown.setAttribute('aria-label', '將 image ' + index + ' 往後排序');
      moveDown.textContent = '↓';
      moveDown.disabled = index === selected.length - 1;
      moveDown.addEventListener('click', function () {
        var tmp;
        if (index >= selected.length - 1) { return; }
        tmp = selected[index + 1];
        selected[index + 1] = selected[index];
        selected[index] = tmp;
        saveHistoryReferences();
        renderThumbs();
      });
      var rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'edit-thumb-remove';
      rm.setAttribute('aria-label', '移除 image ' + index);
      rm.textContent = '×';
      rm.addEventListener('click', function () {
        URL.revokeObjectURL(item.url);
        selected.splice(index, 1);
        if (item.recordId) { saveHistoryReferences(); }
        renderThumbs();
      });
      if (item.url) { wrap.appendChild(im); }
      wrap.appendChild(tag);
      wrap.appendChild(role);
      wrap.appendChild(moveUp);
      wrap.appendChild(moveDown);
      wrap.appendChild(rm);
      thumbs.appendChild(wrap);
    });
    renderSourcePreview();
    if (referenceCount) {
      referenceCount.textContent = String(selected.length) + ' / ' + String(MAX_EDIT_IMAGES);
      referenceCount.setAttribute('aria-label', '已加入 ' + String(selected.length) + ' 張參考圖，最多 ' + String(MAX_EDIT_IMAGES) + ' 張');
      referenceCount.classList.toggle('has-files', selected.length > 0);
    }
    if (dropEl) {
      dropEl.classList.toggle('has-files', selected.length > 0);
    }
    updateMeta();
  }

  // 處理一批選到的檔案：逐張縮圖（allSettled，單張失敗不拖累其他），縮好後才建
  // objectURL 並在仍有空位時加入 selected，避免部分失敗或超量時洩漏 objectURL。
  function handlePickedFiles(fileList) {
    var picked = Array.prototype.slice.call(fileList || []);
    if (!picked.length || restoringHistoryReferences) { return; }
    if (selected.length >= MAX_EDIT_IMAGES) {
      setStatus('最多只能 ' + MAX_EDIT_IMAGES + ' 張，請先移除再加', 'fail');
      return;
    }
    Promise.all(picked.map(function (file) {
      return prepareReference(file).then(function (reference) {
        reference.ok = true;
        return reference;
      }, function () { return { ok: false }; });
    })).then(function (results) {
      var failed = 0, dropped = 0;
      results.forEach(function (r) {
        if (!r.ok) { failed++; return; }
        if (selected.length < MAX_EDIT_IMAGES) {
          selected.push({ blob: r.blob, provenanceInput: r.provenanceInput, url: URL.createObjectURL(r.blob), name: 'image.png', role: editMode === 'product' ? 'product' : (editMode === 'character' ? 'character' : 'style') });
        } else {
          dropped++; // 超過上限：未建 URL，直接丟棄，無洩漏
        }
      });
      renderThumbs();
      if (failed && !selected.length) {
        setStatus('圖片都無法處理，請換有效的影像檔', 'fail');
      } else if (failed) {
        setStatus('有 ' + failed + ' 張無法處理，已略過', 'warn');
      } else if (dropped) {
        setStatus('超過 ' + MAX_EDIT_IMAGES + ' 張，多的已略過', 'warn');
      } else {
        setStatus('已加入 ' + selected.length + ' / ' + MAX_EDIT_IMAGES + ' 張參考圖，接著輸入改圖指令', 'done');
      }
    });
  }

  filesInput.addEventListener('change', function () {
    handlePickedFiles(filesInput.files);
    filesInput.value = ''; // 允許重選同一檔
  });

  // 拖放支援：drop-zone 樣式暗示可拖放，補上 handler 並阻止瀏覽器預設導航離開。
  if (dropEl) {
    dropEl.addEventListener('dragover', function (e) { e.preventDefault(); });
    dropEl.addEventListener('drop', function (e) {
      e.preventDefault();
      handlePickedFiles(e.dataTransfer && e.dataTransfer.files);
    });
  }
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });

  // 快速指令：點一下附加到指令框（已有內容就換行接續），不直接送出、不消耗額度。
  function renderPresets() {
    if (!presetsEl) { return; }
    presetsEl.innerHTML = '';
    presetsForMode(editMode).forEach(function (preset) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'edit-preset';
      chip.textContent = preset.label;
      chip.title = preset.text;
      chip.setAttribute('aria-label', preset.label + '，帶入快速指令：' + preset.text);
      chip.addEventListener('click', function () {
        var current = (promptEl.value || '').trim();
        promptEl.value = current ? current + '\n' + preset.text : preset.text;
        promptEl.focus();
        setStatus('已帶入「' + preset.label + '」，可再自行修改', 'done');
      });
      presetsEl.appendChild(chip);
    });
  }

  function renderKeepOptions() {
    if (!keepEl) { return; }
    keepEl.innerHTML = '';
    Object.keys(KEEP_OPTIONS).forEach(function (key) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'edit-keep' + (keepFlags[key] ? ' is-active' : '');
      chip.textContent = KEEP_OPTIONS[key].label;
      chip.setAttribute('data-edit-keep', key);
      chip.setAttribute('aria-pressed', keepFlags[key] ? 'true' : 'false');
      chip.addEventListener('click', function () {
        keepFlags[key] = !keepFlags[key];
        renderKeepOptions();
      });
      keepEl.appendChild(chip);
    });
  }

  function currentKeepList() {
    return normalizeKeepList(Object.keys(keepFlags).filter(function (key) { return keepFlags[key]; }));
  }

  function currentEditOptions() {
    return {
      mode: editMode,
      strength: editStrength,
      style: styleSelect ? styleSelect.value : 'auto',
      keep: currentKeepList(),
      background: productBackground ? productBackground.value : '',
      lighting: productLighting ? productLighting.value : ''
    };
  }

  function setEditStrength(value) {
    var index;
    editStrength = normalizeStrength(value);
    index = strengthToIndex(editStrength);
    if (strengthSlider) {
      if (strengthSlider.value !== String(index)) { strengthSlider.value = String(index); }
      strengthSlider.setAttribute('aria-valuetext', EDIT_STRENGTHS[editStrength].label);
    }
    if (strengthTrack) {
      // data-seg 給刻度點著色；--seg-index 給填充長度，實際換算在 CSS（見 .segmented-slider）。
      strengthTrack.setAttribute('data-seg', String(index));
      strengthTrack.style.setProperty('--seg-index', String(index));
      strengthTrack.style.setProperty('--seg-max', String(STRENGTH_ORDER.length - 1));
    }
    if (strengthValue) { strengthValue.textContent = EDIT_STRENGTHS[editStrength].label; }
    if (strengthHint) { strengthHint.textContent = EDIT_STRENGTHS[editStrength].hint; }
    updateMeta();
  }

  if (strengthSlider) {
    strengthSlider.addEventListener('input', function () {
      setEditStrength(strengthFromIndex(strengthSlider.value));
    });
  }

  function setEditMode(mode) {
    var copy;
    editMode = mode === 'character' || mode === 'product' ? mode : 'general';
    copy = EDIT_MODE_COPY[editMode];
    Array.prototype.forEach.call(document.querySelectorAll('[data-edit-mode]'), function (button) {
      var active = button.getAttribute('data-edit-mode') === editMode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (productControls) {
      productControls.hidden = editMode !== 'product';
    }
    if (promptLabel) {
      promptLabel.textContent = copy.label;
    }
    if (promptEl) {
      promptEl.placeholder = copy.placeholder;
      promptEl.setAttribute('aria-label', copy.label);
    }
    selected.forEach(function (item) {
      if (item.recordId) { return; }
      if (editMode === 'character') { item.role = 'character'; }
      if (editMode === 'product') { item.role = 'product'; }
    });
    renderPresets();
    renderThumbs();
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-edit-mode]'), function (button) {
    button.addEventListener('click', function () {
      setEditMode(button.getAttribute('data-edit-mode'));
    });
  });
  renderKeepOptions();
  setEditStrength(DEFAULT_STRENGTH);
  setEditMode('general');
  mountEditWorkbench();
  setResultActionsEnabled(false);
  var historyReferencesRestored = restoreHistoryReferences();

  root.ImageEdit.addHistoryReference = function (recordId) {
    return historyReferencesRestored.then(function () {
      if (editInFlight) { throw new Error('請等待目前的改圖完成。'); }
      if (selected.some(function (item) { return item.recordId === recordId; })) { return; }
      if (selected.length >= MAX_EDIT_IMAGES) { throw new Error('參考圖已滿，請先移除一張。'); }
      var role = editMode === 'general' ? 'style' : editMode;
      return prepareHistoryReference({ recordId: recordId, role: role }).then(function (reference) {
        if (reference.error) { throw new Error('此作品沒有可用的本機原圖（' + reference.error + '）。'); }
        if (editInFlight || selected.length >= MAX_EDIT_IMAGES) {
          URL.revokeObjectURL(reference.url);
          throw new Error('改圖正在處理或參考圖已滿，請稍後再試。');
        }
        selected.push(reference);
        renderThumbs();
        if (saveHistoryReferences() && providerAvailable !== false) { setStatus('歷史參考圖已加入。第一張歷史參考圖會是改圖親本。', 'done'); }
      });
    });
  };

  function dataUrlToBlob(dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.indexOf('data:') !== 0) {
      return null;
    }
    var commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) { return null; }
    var meta = dataUrl.slice(0, commaIdx);
    var raw = dataUrl.slice(commaIdx + 1);
    var mimeMatch = meta.match(/data:([^;]+)/);
    var mime = (mimeMatch && mimeMatch[1]) || 'image/png';
    var isBase64 = meta.indexOf(';base64') !== -1;
    try {
      var binary = isBase64 ? atob(raw) : decodeURIComponent(raw);
      var len = binary.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mime });
    } catch (_) {
      return null;
    }
  }

  function renderSingleResult() {
    var im = document.createElement('img');
    stage.innerHTML = '';
    im.src = lastResult.image;
    im.alt = 'AI 改圖結果';
    im.className = 'stage-img';
    stage.appendChild(im);
  }

  // 前後對比：後圖用 clip-path 依滑桿位置裁切，露出下層原圖；純 CSS，無額外相依。
  function renderCompare() {
    var wrap = document.createElement('div');
    var before = document.createElement('img');
    var after = document.createElement('img');
    var range = document.createElement('input');
    var beforeTag = document.createElement('span');
    var afterTag = document.createElement('span');
    stage.innerHTML = '';
    wrap.className = 'edit-compare';
    wrap.style.setProperty('--split', '50%');
    before.className = 'edit-compare-img edit-compare-before';
    before.src = lastResult.beforeUrl;
    before.alt = '改圖前的原圖';
    after.className = 'edit-compare-img edit-compare-after';
    after.src = lastResult.image;
    after.alt = 'AI 改圖結果';
    beforeTag.className = 'edit-compare-tag is-before';
    beforeTag.textContent = '原圖';
    afterTag.className = 'edit-compare-tag is-after';
    afterTag.textContent = '改後';
    range.type = 'range';
    range.min = '0';
    range.max = '100';
    range.value = '50';
    range.className = 'edit-compare-range';
    range.setAttribute('aria-label', '拖曳比較原圖與改圖結果');
    range.addEventListener('input', function () {
      wrap.style.setProperty('--split', range.value + '%');
    });
    wrap.appendChild(before);
    wrap.appendChild(after);
    wrap.appendChild(beforeTag);
    wrap.appendChild(afterTag);
    wrap.appendChild(range);
    stage.appendChild(wrap);
  }

  function renderResult() {
    if (!lastResult) { return; }
    if (compareOn && lastResult.beforeUrl) { renderCompare(); } else { renderSingleResult(); }
  }

  // 失敗時把 FailureAdvice 的可執行步驟渲染在畫布上（與生成分頁同一份文案來源）。
  // reason 是這次失敗的原因：手機捲到這裡時，寫著原因的狀態列在畫面外。
  function renderFailureAdvice(code, reason) {
    var advice;
    var box, why, title, list;
    if (!root.FailureAdvice) { return; }
    advice = root.FailureAdvice.getAdvice(code, {});
    stage.innerHTML = ''; // 換掉 resetResult 放的 placeholder，避免建議疊在空狀態下方
    box = document.createElement('div');
    why = document.createElement('p');
    title = document.createElement('strong');
    list = document.createElement('ul');
    box.className = 'failure-advice';
    why.textContent = reason;
    title.textContent = advice.title;
    advice.steps.forEach(function (step) {
      var item = document.createElement('li');
      item.textContent = step;
      list.appendChild(item);
    });
    box.appendChild(why);
    box.appendChild(title);
    box.appendChild(list);
    stage.classList.add('has-failure-advice');
    stage.appendChild(box);
  }

  function showResult(mapped, finalPrompt, userPrompt, beforeBlob) {
    if (lastResult && lastResult.beforeUrl) { URL.revokeObjectURL(lastResult.beforeUrl); }
    lastResult = {
      image: mapped.image,
      prompt: userPrompt,
      providerPrompt: finalPrompt,
      // 另建一份 objectURL：使用者之後移除縮圖也不會讓對比圖失效。
      beforeUrl: URL.createObjectURL(beforeBlob)
    };
    compareOn = Boolean(lastResult.beforeUrl);
    if (compareBtn) { compareBtn.setAttribute('aria-pressed', compareOn ? 'true' : 'false'); }
    renderResult();
    var dataUrl = mapped.image;
    var blob;
    if (dlLink._blobUrl) {
      try { URL.revokeObjectURL(dlLink._blobUrl); } catch (_) {}
      dlLink._blobUrl = null;
    }
    blob = dataUrlToBlob(dataUrl);
    if (blob && typeof URL.createObjectURL === 'function') {
      dlLink._blobUrl = URL.createObjectURL(blob);
      dlLink.href = dlLink._blobUrl;
    } else {
      dlLink.href = dataUrl;
    }
    dlLink.download = 'edit_' + Date.now().toString(36) + (dataUrl.indexOf('data:image/jpeg') === 0 ? '.jpg' : '.png');
    dlLink.classList.remove('is-disabled');
    dlLink.removeAttribute('aria-disabled');
    setResultActionsEnabled(true);
    if (compareBtn) { compareBtn.disabled = !lastResult.beforeUrl; }
    setPreviewState('done', '完成');
    if (providerMeta) {
      providerMeta.textContent = mapped.provider ? ('來源：' + mapped.provider) : PROVIDER_HINT;
    }

  }

  if (compareBtn) {
    compareBtn.addEventListener('click', function () {
      if (!lastResult || !lastResult.beforeUrl) { return; }
      compareOn = !compareOn;
      compareBtn.setAttribute('aria-pressed', compareOn ? 'true' : 'false');
      renderResult();
    });
  }

  // 用結果再改一次：結果 dataURL → Blob → 走同一條縮圖路徑，取代目前參考圖，形成迭代閉環。
  if (reuseBtn) {
    reuseBtn.addEventListener('click', function () {
      if (!lastResult) { return; }
      reuseBtn.disabled = true;
      Promise.resolve(dataUrlToBlob(lastResult.image)) // CSP 的 connect-src 不准 fetch(data:)
        .then(prepareReference)
        .then(function (reference) {
          var blob = reference.blob;
          selected.forEach(function (item) { URL.revokeObjectURL(item.url); });
          selected = [{ blob: blob, provenanceInput: reference.provenanceInput, url: URL.createObjectURL(blob), name: 'edited.png', role: editMode === 'product' ? 'product' : (editMode === 'character' ? 'character' : 'style') }];
          saveHistoryReferences();
          renderThumbs();
          resetResult();
          setStatus('已把結果放回參考圖，改一下指令就能再改一次', 'done');
        })
        .catch(function () {
          reuseBtn.disabled = false;
          setStatus('無法把結果轉成參考圖，請先下載再手動上傳', 'fail');
        });
    });
  }

  function setEditTransformStatus(message, kind) {
    var box = byId('editTransformStatus');
    if (!box) { return; }
    box.textContent = message || '';
    box.className = 'transform-status' + (kind ? ' ' + kind : '');
  }

  // 加效果：重用生成分頁的 /prompt/enhance 管線，把中文效果融進改圖指令。
  if (applyEffectBtn) {
    applyEffectBtn.addEventListener('click', function () {
      var base = (promptEl.value || '').trim();
      var effect = effectInput ? (effectInput.value || '').trim() : '';
      var elapsedTimer;
      if (!root.PromptEnhancer) { return; }
      if (!base) {
        setEditTransformStatus('請先輸入中文改圖指令', 'fail');
        promptEl.focus();
        return;
      }
      if (!effect) {
        setEditTransformStatus('請先說明想要的效果', 'fail');
        if (effectInput) { effectInput.focus(); }
        return;
      }
      applyEffectBtn.disabled = true;
      applyEffectBtn.setAttribute('aria-busy', 'true');
      elapsedTimer = root.ElapsedTimer.start({
        onTick: function (seconds) {
          setEditTransformStatus('AI 套用效果中… 已用 ' + seconds + ' 秒', 'busy');
          applyEffectBtn.textContent = '套用中… ' + seconds + ' 秒';
        }
      });
      root.PromptEnhancer.applyEffect(base, effect).then(function (result) {
        var message;
        promptEl.value = result.prompt;
        message = '已套用效果 · ' + (result.provider === 'gemini' ? 'Gemini' : '離線強化') + ' · 耗時 ' + elapsedTimer.stop() + ' 秒';
        if (result.warnings && result.warnings.length) { message += ' · ' + result.warnings.join('、'); }
        setEditTransformStatus(message, 'done');
      }, function (error) {
        setEditTransformStatus('套用效果失敗（耗時 ' + elapsedTimer.stop() + ' 秒）：' + (error && error.message ? error.message : error), 'fail');
      }).then(function () {
        applyEffectBtn.disabled = false;
        applyEffectBtn.removeAttribute('aria-busy');
        applyEffectBtn.textContent = '用 AI 套用效果';
      });
    });
  }

  if (copyPromptBtn) {
    copyPromptBtn.addEventListener('click', function () {
      var text = lastResult ? lastResult.providerPrompt : composeEditPrompt(promptEl.value || '', selected, currentEditOptions());
      if (!text) {
        setStatus('還沒有可複製的指令', 'warn');
        return;
      }
      if (!navigator.clipboard || !navigator.clipboard.writeText) {
        setStatus('這個瀏覽器不支援自動複製，請手動選取指令', 'warn');
        return;
      }
      navigator.clipboard.writeText(text).then(function () {
        setStatus('已複製完整改圖指令', 'done');
        toast('已複製完整改圖指令', 'done');
      }, function () {
        setStatus('複製失敗，請手動選取指令', 'warn');
      });
    });
  }

  goBtn.addEventListener('click', function () {
    submitEdit();
    if (!editInFlight) { reveal(statusEl, 'center'); } // 沒送出去：原因寫在狀態列
  });

  function submitEdit() {
    var elapsedTimer;
    if (editInFlight || restoringHistoryReferences) { return; }
    if (providerAvailable === false) {
      setStatus(EDIT_PROVIDER_UNAVAILABLE_MESSAGE, 'fail');
      setPreviewState('error', '服務不可用');
      return;
    }
    var check = validateEditSelection(selected.length);
    if (!check.ok) {
      setStatus(check.error, 'fail');
      setPreviewState('error', '需要參考圖');
      return;
    }
    // 訊息要指出那個下拉在哪：它是縮圖上的小 select，光說「標成角色」找不到。
    if (editMode === 'character' && !selected.some(function (item) { return normalizeReferenceRole(item.role) === 'character'; })) {
      setStatus('角色一致模式需要至少一張標成「角色」的參考圖 — 用縮圖下方的選單改', 'fail');
      setPreviewState('error', '檢查參考圖');
      return;
    }
    if (editMode === 'product' && !selected.some(function (item) { return normalizeReferenceRole(item.role) === 'product'; })) {
      setStatus('產品照模式需要至少一張標成「產品」的參考圖 — 用縮圖下方的選單改', 'fail');
      setPreviewState('error', '檢查參考圖');
      return;
    }
    var savedReferences = selected.filter(function (item) { return item.recordId; });
    if (savedReferences.length) {
      var records = root.ImageHistoryStore.loadRecords();
      for (var i = 0; i < savedReferences.length; i++) {
        var reference = savedReferences[i];
        var current = recordImage(records, reference.recordId);
        var error = reference.error || (!current ? 'MISSING_REFERENCE' : (current !== reference.sourceImage ? 'STALE_REFERENCE' : ''));
        if (error) {
          setStatus('歷史參考圖無法使用（' + error + '），請移除後再加入。', 'fail');
          return;
        }
      }
    }
    var sourceRecordId = savedReferences.length ? savedReferences[0].recordId : '';
    var prompt = (promptEl.value || '').trim();
    if (!prompt) {
      setStatus('請輸入改圖指令', 'fail');
      setPreviewState('error', '需要改圖指令');
      return;
    }
    // 驗證框在分頁外層與生成分頁共用；沒過就別送，否則後端一定回 403。
    if (typeof isTurnstileRequired === 'function' && isTurnstileRequired()
      && !(typeof readTurnstileToken === 'function' && readTurnstileToken())) {
      setStatus('請先完成上方的真人驗證，再按開始改圖', 'fail');
      setPreviewState('error', '需要真人驗證');
      return;
    }

    editInFlight = true;
    updateGoButton();
    resetResult(); // 送出前先清舊結果，避免失敗時殘留可下載的舊圖
    setPreviewState('busy', '改圖中');
    revealResult();
    elapsedTimer = root.ElapsedTimer.start({
      onTick: function (seconds) {
        setStatus('AI 改圖中… 已用 ' + seconds + ' 秒', '');
        goBtn.textContent = '改圖中… ' + seconds + ' 秒';
      }
    });
    var token = typeof readTurnstileToken === 'function' ? readTurnstileToken() : '';
    var finalPrompt = composeEditPrompt(prompt, selected, currentEditOptions());
    var fd = buildEditFormData(finalPrompt, selected.map(function (s) { return s.blob; }), token);
    var receiptInputs = selected.map(function (item) { return item.provenanceInput; });
    var beforeBlob = (savedReferences[0] || selected[0]).blob;
    var modeLabel = EDIT_MODE_COPY[editMode].title;

    fetch('/edit', { method: 'POST', body: fd })
      .then(function (resp) {
        return resp.json().catch(function () { return {}; }).then(function (data) {
          return { ok: resp.ok, status: resp.status, data: data };
        });
      })
      .then(function (r) {
        var mapped = mapEditResponse(r.ok, r.status, r.data);
        if (mapped.image) {
          showResult(mapped, finalPrompt, prompt, beforeBlob);
          document.dispatchEvent(new CustomEvent('imagegen:generated', {
            detail: createHistoryRecord(r.data, finalPrompt, receiptInputs, { userPrompt: prompt, modeLabel: modeLabel, sourceRecordId: sourceRecordId })
          }));
          setStatus('完成 ✓ · 耗時 ' + elapsedTimer.stop() + ' 秒', 'done');
        } else {
          setStatus('改圖失敗（耗時 ' + elapsedTimer.stop() + ' 秒）：' + mapped.error, 'fail');
          setPreviewState('error', '改圖失敗');
          renderFailureAdvice(mapped.code, mapped.error);
        }
      })
      .catch(function (e) {
        var reason = '連線失敗（耗時 ' + elapsedTimer.stop() + ' 秒）：' + (e && e.message ? e.message : e);
        setStatus(reason, 'fail');
        setPreviewState('error', '連線失敗');
        renderFailureAdvice('network', reason);
      })
      .then(function () {
        elapsedTimer.stop();
        if (typeof resetTurnstileWidget === 'function') { resetTurnstileWidget(); }
        editInFlight = false;
        updateGoButton();
        goBtn.textContent = '✦ 開始改圖';
        var panel = byId('panel-edit');
        var image = stage.querySelector('.edit-compare-after');
        if (panel.hidden) { // 在別的分頁等：切回來再帶去看結果
          new MutationObserver(function (_, observer) { observer.disconnect(); revealResult(); })
            .observe(panel, { attributes: true, attributeFilter: ['hidden'] });
        } else if (document.activeElement !== promptEl) { // 正在打下一句指令就別把畫面捲走
          Promise.resolve(image && image.decode()).catch(function () {}).then(revealResult); // 圖還沒有高度時捲不到位
        }
      });
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
