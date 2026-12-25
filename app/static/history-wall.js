(function (root) {
  'use strict';

  var records = [];
  var selectedRecordId = '';
  var selectedRecordIds = {};
  var receiptWrites = Promise.resolve();
  var pendingReceipts = {};
  var detailVerification = 0;
  var filters = { query: '', model: '', size: '', dateFrom: '', dateTo: '', favoritesOnly: false, cloudOnly: false };

  function el(id) {
    return document.getElementById(id);
  }

  function toText(value) {
    if (value === null || value === undefined) { return ''; }
    return String(value).trim();
  }

  function clearNode(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function copyRecord(record) {
    var copy = {};
    var key;
    if (!record || typeof record !== 'object') { return copy; }
    for (key in record) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        copy[key] = record[key];
      }
    }
    return copy;
  }

  function extensionFromImageData(image) {
    var source = toText(image).toLowerCase();
    if (source.indexOf('data:image/jpeg') === 0 || source.indexOf('data:image/jpg') === 0) { return '.jpg'; }
    if (source.indexOf('data:image/webp') === 0) { return '.webp'; }
    if (source.indexOf('data:image/gif') === 0) { return '.gif'; }
    return '.png';
  }

  function makeButton(label, className) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = className || 'btn secondary';
    button.textContent = label;
    return button;
  }

  function makeAnchor(label, href, className) {
    var anchor = document.createElement('a');
    anchor.className = className || 'btn secondary';
    anchor.textContent = label;
    anchor.href = href;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    return anchor;
  }

  function copyWithApp(text) {
    if (root.ImageGenApp && typeof root.ImageGenApp.copyText === 'function') {
      return root.ImageGenApp.copyText(text);
    }
    return Promise.reject(new Error('複製功能尚未就緒'));
  }

  function setAppStatus(text, cls) {
    if (root.ImageGenApp && typeof root.ImageGenApp.setStatus === 'function') {
      root.ImageGenApp.setStatus(text, cls);
    }
  }

  function safeStore(label, fn, fallback) {
    try {
      return fn();
    } catch (error) {
      setAppStatus(label, 'fail');
      return fallback;
    }
  }

  function confirmAction(message) {
    if (typeof root.confirm === 'function') {
      return root.confirm(message);
    }
    return true;
  }

  function getSelectedRecordIds() {
    var ids = [];
    var id;
    for (id in selectedRecordIds) {
      if (Object.prototype.hasOwnProperty.call(selectedRecordIds, id) && selectedRecordIds[id]) {
        ids.push(id);
      }
    }
    return ids;
  }

  function clearHistorySelection() {
    selectedRecordIds = {};
    updateBatchToolbar();
    renderHistoryWall();
  }

  function recordDateKey(record) {
    var createdAt = toText(record && record.createdAt);
    if (/^\d{4}-\d{2}-\d{2}/.test(createdAt)) {
      return createdAt.slice(0, 10);
    }
    return '';
  }

  function validateHistoryImageUrl(image) {
    var source = toText(image);
    if (source.indexOf('data:image/') === 0 || source.indexOf('http://') === 0 || source.indexOf('https://') === 0) {
      return source;
    }
    throw new Error('歷史圖片網址格式不正確');
  }

  function safeCloudUrl(value) {
    var source = toText(value);
    if (source.indexOf('https://') === 0 || source.indexOf('http://') === 0) { return source; }
    if (source.charAt(0) === '/' && source.indexOf('//') !== 0) { return source; }
    return '';
  }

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

  function downloadHistoryImage(record) {
    var sourceRecord = record || getSelectedRecord();
    var id = toText(sourceRecord && sourceRecord.id) || Date.now().toString(36);
    var image;
    var ext;
    var filename;
    var blob;
    var link;
    var blobUrl;
    try {
      image = validateHistoryImageUrl(sourceRecord && sourceRecord.image);
    } catch (error) {
      setAppStatus('下載失敗：' + error.message, 'fail');
      return;
    }
    ext = extensionFromImageData(image);
    filename = 'history_' + id + ext;
    blob = dataUrlToBlob(image);
    link = document.createElement('a');
    if (blob && root.URL && typeof root.URL.createObjectURL === 'function') {
      blobUrl = root.URL.createObjectURL(blob);
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      setTimeout(function () {
        if (link.parentNode) {
          link.parentNode.removeChild(link);
        }
        try { root.URL.revokeObjectURL(blobUrl); } catch (_) {}
      }, 30000);
      return;
    }
    link.href = image;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    setTimeout(function () {
      if (link.parentNode) {
        link.parentNode.removeChild(link);
      }
    }, 2000);
  }

  function regenerateHistoryImage(record) {
    openHistoryDetail(record);
  }

  function copyHistoryPrompt(record) {
    var sourceRecord = record || getSelectedRecord();
    copyWithApp(toText(sourceRecord && (sourceRecord.providerPrompt || sourceRecord.prompt))).then(function () {
      setAppStatus('已複製歷史提示詞', 'done');
    }).catch(function (error) {
      setAppStatus('複製失敗：' + error.message, 'fail');
    });
  }

  function findRecordById(id) {
    var targetId = toText(id);
    var i;
    if (!targetId) { return null; }
    if (root.ImageHistoryStore && typeof root.ImageHistoryStore.findRecordById === 'function') {
      return root.ImageHistoryStore.findRecordById(records, targetId);
    }
    for (i = 0; i < records.length; i += 1) {
      if (toText(records[i] && records[i].id) === targetId) {
        return records[i];
      }
    }
    return null;
  }

  function normalizeRecordForUi(record) {
    if (!record) { return null; }
    if (root.ImageHistoryStore && typeof root.ImageHistoryStore.normalizeRecord === 'function') {
      try {
        return root.ImageHistoryStore.normalizeRecord(record);
      } catch (error) {
        return null;
      }
    }
    return copyRecord(record);
  }

  function getSelectedRecord() {
    return normalizeRecordForUi(findRecordById(selectedRecordId));
  }

  function getRecordTags(record) {
    var raw = record && record.tags;
    var tags = [];
    var i;
    var tag;
    if (Array.isArray(raw)) {
      for (i = 0; i < raw.length; i += 1) {
        tag = toText(raw[i]);
        if (tag) { tags.push(tag); }
      }
      return tags;
    }
    if (typeof raw === 'string') {
      raw = raw.split(',');
      for (i = 0; i < raw.length; i += 1) {
        tag = toText(raw[i]);
        if (tag) { tags.push(tag); }
      }
    }
    return tags;
  }

  // size preset → 方形/橫向/直向 三向分類，對齊 index.html 的 historySizeFilter 選項值。
  function sizeOrientation(size) {
    switch (toText(size)) {
      case 'square': case 'landscape': case 'portrait':
        return toText(size);
      case 'ig_post':
        return 'square';
      case 'ppt_16_9': case 'youtube_thumb': case 'hero_21_9':
        return 'landscape';
      case 'ig_story': case 'mobile_wallpaper': case 'poster_3_4': case 'a4_illustration':
        return 'portrait';
      default:
        return 'square';
    }
  }

  // steps/cfgScale → 草稿/平衡/精緻/自訂 中文畫質檔（對齊 app.js QUALITY_PRESETS）。
  // 對一般使用者隱藏 schnell/dev 這種內部模型代號。
  function qualityLabel(record) {
    if (!record) { return '平衡'; }
    var steps = record.steps;
    var cfg = record.cfgScale;
    var hasSteps = steps !== null && steps !== undefined && steps !== '';
    var hasCfg = cfg !== null && cfg !== undefined && cfg !== '';
    if (!hasSteps && !hasCfg) {
      if (record.model === 'schnell') { return '草稿'; }
      return '平衡';
    }
    var s = Number(steps);
    var c = Number(cfg);
    if (s === 10 && c === 3) { return '草稿'; }
    if (s === 45 && c === 4) { return '精緻'; }
    return '自訂';
  }

  function recordMatchesFilters(record) {
    var sourceRecord = normalizeRecordForUi(record) || record;
    var query = toText(filters.query).toLowerCase();
    var tags = getRecordTags(sourceRecord);
    var tagText = '';
    var searchable;
    var i;
    if (!sourceRecord) { return false; }
    if (filters.model && qualityLabel(sourceRecord) !== filters.model) { return false; }
    if (filters.size && sizeOrientation(toText(sourceRecord.size)) !== filters.size) { return false; }
    if (filters.dateFrom && (!recordDateKey(sourceRecord) || recordDateKey(sourceRecord) < filters.dateFrom)) { return false; }
    if (filters.dateTo && (!recordDateKey(sourceRecord) || recordDateKey(sourceRecord) > filters.dateTo)) { return false; }
    if (filters.favoritesOnly && sourceRecord.favorite !== true) { return false; }
    if (filters.cloudOnly && !safeCloudUrl(sourceRecord.cloudShareUrl) && !safeCloudUrl(sourceRecord.cloudDeleteUrl)) { return false; }
    if (!query) { return true; }
    for (i = 0; i < tags.length; i += 1) {
      tagText += ' ' + tags[i];
    }
    searchable = [
      toText(sourceRecord.prompt),
      toText(sourceRecord.providerPrompt),
      toText(sourceRecord.provider),
      toText(sourceRecord.cloudShareUrl),
      toText(sourceRecord.cloudDeleteUrl),
      tagText
    ].join(' ').toLowerCase();
    return searchable.indexOf(query) !== -1;
  }

  function applyHistoryFilters() {
    var search = el('historySearch');
    var model = el('historyModelFilter');
    var size = el('historySizeFilter');
    var dateFrom = el('historyDateFrom');
    var dateTo = el('historyDateTo');
    var favoritesOnly = el('historyFavoritesOnly');
    var cloudOnly = el('historyCloudOnly');
    filters.query = search ? toText(search.value) : '';
    filters.model = model ? toText(model.value) : '';
    filters.size = size ? toText(size.value) : '';
    filters.dateFrom = dateFrom ? toText(dateFrom.value) : '';
    filters.dateTo = dateTo ? toText(dateTo.value) : '';
    filters.favoritesOnly = !!(favoritesOnly && favoritesOnly.checked);
    filters.cloudOnly = !!(cloudOnly && cloudOnly.checked);
    renderHistoryWall();
  }

  function getVisibleRecords() {
    var visibleRecords = [];
    var i;
    for (i = 0; i < records.length; i += 1) {
      if (recordMatchesFilters(records[i])) {
        visibleRecords.push(records[i]);
      }
    }
    return visibleRecords;
  }

  function updateBatchToolbar() {
    var toolbar = el('historyBatchBar');
    var filters = el('historyFilters');
    var clearHistoryButton = el('clearHistory');
    var exportAllButton = el('exportAllHistoryJson');
    var countNode = el('historySelectionCount');
    var deleteButton = el('deleteSelectedHistory');
    var clearButton = el('clearHistorySelection');
    var count = getSelectedRecordIds().length;
    if (toolbar) {
      toolbar.hidden = records.length === 0;
    }
    if (filters) {
      filters.hidden = records.length === 0;
    }
    if (clearHistoryButton) {
      clearHistoryButton.hidden = records.length === 0;
      clearHistoryButton.disabled = records.length === 0;
    }
    if (exportAllButton) {
      exportAllButton.hidden = records.length === 0;
      exportAllButton.disabled = records.length === 0;
    }
    if (countNode) {
      countNode.textContent = count ? '已選取 ' + String(count) + ' 筆歷史作品' : '尚未選取作品';
    }
    if (deleteButton) {
      deleteButton.disabled = count === 0;
    }
    if (clearButton) {
      clearButton.disabled = count === 0;
    }
  }

  function toggleHistorySelection(record, checked) {
    var sourceRecord = normalizeRecordForUi(record);
    if (!sourceRecord) { return; }
    if (checked) {
      selectedRecordIds[sourceRecord.id] = true;
    } else {
      delete selectedRecordIds[sourceRecord.id];
    }
    updateBatchToolbar();
  }

  function selectVisibleHistory() {
    var visibleRecords = getVisibleRecords();
    var i;
    for (i = 0; i < visibleRecords.length; i += 1) {
      selectedRecordIds[toText(visibleRecords[i] && visibleRecords[i].id)] = true;
    }
    renderHistoryWall();
    updateBatchToolbar();
  }

  function renderTagList(record) {
    var tags = getRecordTags(record);
    var list;
    var chip;
    var i;
    if (!tags.length) { return null; }
    list = document.createElement('div');
    list.className = 'history-tags';
    for (i = 0; i < tags.length; i += 1) {
      chip = document.createElement('span');
      chip.className = 'history-tag';
      chip.textContent = tags[i];
      list.appendChild(chip);
    }
    return list;
  }

  function formatHistoryMeta(record) {
    var parts = [];
    if (!record) { return ''; }
    parts.push('畫質：' + qualityLabel(record));
    parts.push('尺寸：' + (toText(record.size) || 'square'));
    parts.push('Seed：' + String(record.seed || 0));
    if (record.width && record.height) { parts.push('解析度：' + record.width + '×' + record.height); }
    if (record.provider) { parts.push('Provider：' + toText(record.provider)); }
    if (record.mode) { parts.push('模式：' + (record.mode === 'agent' ? '智慧體' : '一般')); }
    if (record.recommended) { parts.push('推薦圖'); }
    parts.push('版本：v' + String(record.versionNumber || 1));
    if (record.createdAt) { parts.push('建立：' + toText(record.createdAt)); }
    return parts.join(' · ');
  }

  function formatQaReport(record) {
    var report = record && record.qaReport;
    var parts = [];
    var issues;
    var imageQuality;
    var qualityIssues;
    var visionQa;
    var visionIssues;
    var provider;
    var retry;
    if (!report) { return '尚未建立 QAReport'; }
    parts.push('Prompt 符合度：' + String(report.promptMatchScore || 0) + '/100');
    parts.push('構圖：' + String(report.compositionScore || 0) + '/100');
    parts.push('畫質：' + String(report.visualQualityScore || 0) + '/100');
    if (report.textAccuracyScore !== null && report.textAccuracyScore !== undefined) {
      parts.push('文字準確度：' + String(report.textAccuracyScore || 0) + '/100');
    }
    parts.push('建議：' + (toText(report.recommendation) || 'keep'));
    if (report.reason) { parts.push('原因：' + toText(report.reason)); }
    issues = Array.isArray(report.detectedIssues) ? report.detectedIssues : [];
    if (issues.length) { parts.push('偵測問題：' + issues.join('；')); }
    imageQuality = report.imageQuality;
    if (imageQuality) {
      qualityIssues = Array.isArray(imageQuality.issues) ? imageQuality.issues : [];
      if (imageQuality.checked === false) {
        parts.push('圖片檢查：未能讀取圖片標頭，建議人工確認');
      } else {
        parts.push(
          '圖片檢查：' +
          (toText(imageQuality.mime) || 'unknown') +
          ' · ' +
          String(imageQuality.width || 0) +
          '×' +
          String(imageQuality.height || 0) +
          ' · ' +
          String(Math.round(Number(imageQuality.byteSize || 0) / 1024)) +
          ' KB'
        );
      }
      if (qualityIssues.length) { parts.push('圖片檢查問題：' + qualityIssues.join('；')); }
    }
    visionQa = report.visionQa;
    if (visionQa) {
      if (visionQa.available === false) {
        parts.push('視覺 QA：暫時不可用，已使用本機 QA');
      } else {
        provider = visionQa.provider === 'gemini' ? 'Gemini' : (toText(visionQa.provider) || 'Vision');
        parts.push('視覺 QA：' + provider);
        if (visionQa.promptMatchScore !== undefined) { parts.push('視覺符合度：' + String(visionQa.promptMatchScore || 0) + '/100'); }
        if (visionQa.compositionScore !== undefined) { parts.push('視覺構圖：' + String(visionQa.compositionScore || 0) + '/100'); }
        if (visionQa.visualQualityScore !== undefined) { parts.push('視覺畫質：' + String(visionQa.visualQualityScore || 0) + '/100'); }
        if (visionQa.textAccuracyScore !== undefined && visionQa.textAccuracyScore !== null) {
          parts.push('視覺文字準確度：' + String(visionQa.textAccuracyScore || 0) + '/100');
        }
        if (visionQa.recommendation) { parts.push('視覺建議：' + toText(visionQa.recommendation)); }
        if (visionQa.reason) { parts.push('視覺原因：' + toText(visionQa.reason)); }
        visionIssues = Array.isArray(visionQa.detectedIssues) ? visionQa.detectedIssues : [];
        if (visionIssues.length) { parts.push('視覺 QA 問題：' + visionIssues.join('；')); }
      }
    }
    if (record.agentRecommendation) { parts.push('智慧體推薦：' + toText(record.agentRecommendation)); }
    retry = record.autoRetry;
    if (retry && retry.action && retry.action !== 'none') { parts.push('重試策略：' + toText(retry.message || retry.reason)); }
    return parts.join('\n');
  }

  function setDetailText(id, value) {
    var node = el(id);
    if (node) { node.textContent = toText(value); }
  }

  function renderCloudLinks(record) {
    var section = el('historyCloudSection');
    var meta = el('historyCloudMeta');
    var share = el('openHistoryCloudShare');
    var remove = el('openHistoryCloudDelete');
    var shareUrl = safeCloudUrl(record && record.cloudShareUrl);
    var deleteUrl = safeCloudUrl(record && record.cloudDeleteUrl);
    var parts = [];
    if (!section) { return; }
    if (!shareUrl && !deleteUrl) {
      section.hidden = true;
      if (share) { share.removeAttribute('href'); }
      if (remove) { remove.removeAttribute('href'); }
      return;
    }
    section.hidden = false;
    if (share) {
      share.hidden = !shareUrl;
      if (shareUrl) { share.href = shareUrl; } else { share.removeAttribute('href'); }
    }
    if (remove) {
      remove.hidden = !deleteUrl;
      if (deleteUrl) { remove.href = deleteUrl; } else { remove.removeAttribute('href'); }
    }
    parts.push('已保存到：' + (toText(record.cloudStorage) || 'R2'));
    parts.push('Prompt：' + (record.cloudPromptPublic ? '公開' : '隱藏'));
    if (record.cloudSavedAt) { parts.push('保存時間：' + toText(record.cloudSavedAt)); }
    if (meta) { meta.textContent = parts.join(' · '); }
  }

  function getCloudRecords() {
    var cloudRecords = [];
    var i;
    var record;
    for (i = 0; i < records.length; i += 1) {
      record = normalizeRecordForUi(records[i]);
      if (record && (safeCloudUrl(record.cloudShareUrl) || safeCloudUrl(record.cloudDeleteUrl))) {
        cloudRecords.push(record);
      }
    }
    return cloudRecords;
  }

  function copyCloudRecordLink(record, fieldName) {
    var sourceRecord = normalizeRecordForUi(record);
    var value = safeCloudUrl(sourceRecord && sourceRecord[fieldName]);
    if (!value) {
      setAppStatus('沒有可複製的雲端連結', 'warn');
      return;
    }
    copyWithApp(value).then(function () {
      setAppStatus(fieldName === 'cloudDeleteUrl' ? '已複製雲端刪除連結' : '已複製雲端分享連結', 'done');
    }).catch(function (error) {
      setAppStatus('複製失敗：' + error.message, 'fail');
    });
  }

  function appendCloudMeta(parent, label) {
    var item = document.createElement('span');
    item.textContent = label;
    parent.appendChild(item);
  }

  function createCloudRecordCard(record) {
    var card = document.createElement('article');
    var thumb = document.createElement('img');
    var body = document.createElement('div');
    var title = document.createElement('p');
    var meta = document.createElement('div');
    var actions = document.createElement('div');
    var shareUrl = safeCloudUrl(record.cloudShareUrl);
    var deleteUrl = safeCloudUrl(record.cloudDeleteUrl);
    var detail = makeButton('詳情', 'btn mini secondary');
    var copyShare = makeButton('複製分享', 'btn mini secondary');
    var copyDelete = makeButton('複製刪除', 'btn mini danger');
    var share;
    var remove;

    card.className = 'cloud-record-card';
    thumb.className = 'cloud-record-thumb';
    thumb.src = toText(record.thumbnail || record.image);
    thumb.alt = '雲端作品預覽';
    body.className = 'cloud-record-body';
    title.className = 'cloud-record-title';
    title.textContent = toText(record.prompt || record.providerPrompt) || '未命名雲端作品';
    meta.className = 'cloud-record-meta';
    appendCloudMeta(meta, record.cloudPromptPublic ? 'Prompt 公開' : 'Prompt 隱藏');
    appendCloudMeta(meta, toText(record.cloudStorage) || 'R2');
    if (record.cloudSavedAt) { appendCloudMeta(meta, '保存：' + toText(record.cloudSavedAt)); }
    actions.className = 'cloud-record-actions';

    detail.addEventListener('click', function () {
      openHistoryDetail(record);
    });
    actions.appendChild(detail);

    if (shareUrl) {
      share = makeAnchor('開啟分享頁', shareUrl, 'btn mini secondary');
      actions.appendChild(share);
      copyShare.addEventListener('click', function () { copyCloudRecordLink(record, 'cloudShareUrl'); });
      actions.appendChild(copyShare);
    }
    if (deleteUrl) {
      remove = makeAnchor('開啟刪除頁', deleteUrl, 'btn mini danger');
      actions.appendChild(remove);
      copyDelete.addEventListener('click', function () { copyCloudRecordLink(record, 'cloudDeleteUrl'); });
      actions.appendChild(copyDelete);
    }

    body.appendChild(title);
    body.appendChild(meta);
    body.appendChild(actions);
    card.appendChild(thumb);
    card.appendChild(body);
    return card;
  }

  function renderCloudLibrary() {
    var library = el('cloudLibrary');
    var list = el('cloudRecordList');
    // 面板已移除時提早收工，避免多做一次 getCloudRecords() 全掃描。
    if (!library || !list) { return; }
    var countNode = el('cloudLibraryCount');
    var cloudRecords = getCloudRecords();
    var empty;
    var i;
    clearNode(list);
    if (countNode) {
      countNode.textContent = String(cloudRecords.length) + ' 筆雲端作品';
    }
    if (!cloudRecords.length) {
      empty = document.createElement('div');
      empty.className = 'cloud-record-empty';
      empty.textContent = '尚無雲端作品。生成成功後點「存到雲端」，分享與刪除連結會保存在這裡。';
      list.appendChild(empty);
      return;
    }
    for (i = 0; i < cloudRecords.length; i += 1) {
      list.appendChild(createCloudRecordCard(cloudRecords[i]));
    }
  }

  function openHistoryDetail(record) {
    var sourceRecord = normalizeRecordForUi(record);
    var modal = el('historyDetailModal');
    var image = el('historyDetailImage');
    var tagEditor = el('historyTagEditor');
    var validatedImage;
    if (!sourceRecord || !modal) {
      setAppStatus('找不到作品詳情', 'fail');
      return;
    }
    var switchingRecord = selectedRecordId !== toText(sourceRecord.id);
    selectedRecordId = toText(sourceRecord.id);
    if (image) {
      try {
        validatedImage = validateHistoryImageUrl(sourceRecord.image);
        image.src = validatedImage;
        image.alt = '歷史作品預覽';
      } catch (error) {
        image.removeAttribute('src');
        image.alt = '歷史作品圖片網址格式不正確';
      }
    }
    setDetailText('historyDetailPrompt', sourceRecord.prompt);
    setDetailText('historyDetailProviderPrompt', sourceRecord.providerPrompt);
    setDetailText('historyDetailMeta', formatHistoryMeta(sourceRecord));
    setDetailText('historyDetailQaReport', formatQaReport(sourceRecord));
    var verification = ++detailVerification;
    setDetailText('historyDetailProvenance', sourceRecord.provenance ? '正在驗證原始圖片與 receipt…' : '此舊作品尚無來源 receipt。');
    if (root.ImageProvenance && sourceRecord.provenance) {
      root.ImageProvenance.verifyReceipt(sourceRecord).then(function (result) {
        if (verification !== detailVerification || selectedRecordId !== sourceRecord.id) { return; }
        var internal = { hash_verified: 'hash verified：圖片與 receipt 雜湊相符', modified: 'modified since receipt：圖片或 receipt 已變更', unavailable: '無法讀取原始 bytes／receipt，未驗證' };
        var external = { verified: '已驗證（指定信任錨）', present_untrusted: '存在，簽章有效但簽發者未受信任', invalid: '無效', absent: '未找到', unknown_after_transform: '轉換後未知／可能已剝除', unsupported: '驗證器不可用或格式不支援' };
        setDetailText('historyDetailProvenance', internal[result.status] + '；Content Credentials：' + external[result.credential_status] +
          '；Provider：' + sourceRecord.provenance.provider + '；Model：' + sourceRecord.provenance.model +
          '；來源：' + (sourceRecord.provenance.source_record_ids.join(', ') || '本次生成') +
          '；Receipt SHA-256：' + sourceRecord.provenance.receipt_sha256);
      });
    }
    renderCloudLinks(sourceRecord);
    if (tagEditor) {
      tagEditor.value = getRecordTags(sourceRecord).join(', ');
    }
    renderVersionList(sourceRecord);
    var titleOverlay = el('historyTitleOverlay');
    if (titleOverlay) {
      titleOverlay.hidden = !root.ImageProvenance.localOriginalImage(sourceRecord);
      if (switchingRecord) {
        titleOverlay.open = false;
        el('historyTitleForm').reset();
        setDetailText('historyTitleStatus', '');
      }
    }
    var regenerate = el('regenerateHistoryDetail');
    if (regenerate) { regenerate.hidden = sourceRecord.model === 'canvas' && sourceRecord.provider === 'local'; }
    if (root.ModalA11y && typeof root.ModalA11y.open === 'function') {
      root.ModalA11y.open(modal, el('closeHistoryDetail'));
    } else {
      modal.hidden = false;
    }
  }

  function closeHistoryDetail() {
    detailVerification += 1;
    var modal = el('historyDetailModal');
    if (modal && root.ModalA11y && typeof root.ModalA11y.close === 'function') {
      root.ModalA11y.close(modal);
    } else if (modal) {
      modal.hidden = true;
    }
    selectedRecordId = '';
  }

  function renderVersionList(record) {
    var list = el('historyVersionList');
    var group = [];
    if (!list) { return; }
    clearNode(list);
    if (root.ImageHistoryStore && typeof root.ImageHistoryStore.findVersionGroup === 'function') {
      group = root.ImageHistoryStore.findVersionGroup(records, record);
    }
    if (!group.length) {
      group = record ? [record] : [];
    }
    group.forEach(function (version) {
      var chip = document.createElement('button');
      var label = 'v' + String(version.versionNumber || 1);
      chip.type = 'button';
      chip.className = 'version-chip' + (toText(version.id) === toText(record && record.id) ? ' is-active' : '');
      chip.textContent = label + ' · ' + qualityLabel(version) + ' · ' + (toText(version.size) || 'square');
      chip.addEventListener('click', function () {
        openHistoryDetail(version);
      });
      list.appendChild(chip);
    });
  }

  function buildShareText(record, hidePrompt) {
    var sourceRecord = normalizeRecordForUi(record);
    var lines = [];
    var cloudShareUrl;
    if (!sourceRecord) { return ''; }
    lines.push('AI 圖片作品');
    lines.push('畫質：' + qualityLabel(sourceRecord));
    lines.push('尺寸：' + (toText(sourceRecord.size) || 'square'));
    lines.push('Seed：' + String(sourceRecord.seed || 0));
    lines.push('版本：v' + String(sourceRecord.versionNumber || 1));
    if (sourceRecord.provider) { lines.push('Provider：' + toText(sourceRecord.provider)); }
    cloudShareUrl = safeCloudUrl(sourceRecord.cloudShareUrl);
    if (cloudShareUrl) { lines.push('雲端分享：' + cloudShareUrl); }
    if (!hidePrompt) {
      lines.push('中文描述：' + toText(sourceRecord.prompt));
      lines.push('英文提示詞：' + toText(sourceRecord.providerPrompt));
    }
    return lines.join('\n');
  }

  function copyHistoryShareText() {
    var record = getSelectedRecord();
    var hidePrompt = !!(el('hidePromptInShare') && el('hidePromptInShare').checked);
    if (!record) {
      setAppStatus('尚無可分享的作品', 'warn');
      return;
    }
    copyWithApp(buildShareText(record, hidePrompt)).then(function () {
      setAppStatus('已複製分享文案', 'done');
    }).catch(function (error) {
      setAppStatus('複製失敗：' + error.message, 'fail');
    });
  }

  function safeFilePart(value) {
    return (toText(value) || 'history').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 60) || 'history';
  }

  function reportJsonExportError(message) {
    setAppStatus(message, 'fail');
    if (root.ImageGenApp && typeof root.ImageGenApp.showToast === 'function') {
      root.ImageGenApp.showToast(message, 'warn');
    }
  }

  // Shared single/all export flow adapted from Reese-max/flux-image-gen PR #19
  // (8af0e0c), with failure messages from PR #21 (ae92c1f).
  // Keep PR #24's deferred cleanup and cover failures before anchor creation.
  function downloadJsonPayload(payload, filename) {
    var blob;
    var blobUrl;
    var link;
    var succeeded = false;
    var errorLabel = '作品資料無法序列化為 JSON';
    if (!root.URL || typeof root.URL.createObjectURL !== 'function') {
      reportJsonExportError('瀏覽器不支援匯出 JSON');
      return false;
    }
    try {
      blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      errorLabel = '無法建立下載連結';
      blobUrl = root.URL.createObjectURL(blob);
      errorLabel = '下載觸發失敗';
      link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      succeeded = true;
    } catch (error) {
      reportJsonExportError(errorLabel + '：' + error.message);
    } finally {
      try {
        if (link && link.parentNode) {
          link.parentNode.removeChild(link);
        }
      } catch (error) {
        succeeded = false;
        reportJsonExportError('下載連結清理失敗：' + error.message);
      } finally {
        if (blobUrl) {
          setTimeout(function () {
            try { root.URL.revokeObjectURL(blobUrl); } catch (_) {}
          }, 30000);
        }
      }
    }
    return succeeded;
  }

  function exportHistoryJson() {
    var record = getSelectedRecord();
    var normalized;
    if (!record) {
      setAppStatus('尚無可匯出的作品', 'warn');
      return;
    }
    if (!root.URL || typeof root.URL.createObjectURL !== 'function') {
      reportJsonExportError('瀏覽器不支援匯出 JSON');
      return;
    }
    normalized = normalizeRecordForUi(record);
    if (!normalized) {
      reportJsonExportError('作品資料格式不正確，無法匯出');
      return;
    }
    var promptPublic = !(el('hidePromptInShare') && el('hidePromptInShare').checked);
    if (promptPublic && root.confirm && !root.confirm('匯出的備份檔會包含完整中文描述、英文提示詞、畫面編號與設定。確定公開這些提示詞並匯出？')) {
      setAppStatus('已取消匯出作品 JSON', 'warn');
      if (root.ImageGenApp && typeof root.ImageGenApp.showToast === 'function') {
        root.ImageGenApp.showToast('已取消匯出作品 JSON', 'warn');
      }
      return;
    }
    normalized = root.ImageProvenance.exportArtwork(normalized, { promptPublic: promptPublic });
    if (!downloadJsonPayload(normalized, 'history_' + safeFilePart(normalized.id) + '.json')) {
      return;
    }
    setAppStatus('已匯出備份檔與 receipt；已排除雲端刪除連結與敏感網址。', 'done');
  }

  function downloadReceipt() {
    var record = getSelectedRecord();
    if (!record || !record.provenance) { setAppStatus('此作品尚無來源 receipt', 'warn'); return; }
    downloadJsonPayload(root.ImageProvenance.normalizeReceipt(record.provenance), 'history_' + safeFilePart(record.id) + '.receipt.json');
  }

  function exportAllHistoryJson() {
    var normalized;
    loadHistoryWall();
    if (!records.length) {
      setAppStatus('尚無可匯出的歷史作品', 'warn');
      return;
    }
    if (!confirmAction('匯出的備份檔會包含全部歷史作品、完整提示詞與設定；會排除刪除權杖與敏感網址。確定要匯出？')) {
      setAppStatus('已取消匯出全部歷史 JSON', 'warn');
      if (root.ImageGenApp && typeof root.ImageGenApp.showToast === 'function') {
        root.ImageGenApp.showToast('已取消匯出全部歷史 JSON', 'warn');
      }
      return;
    }
    try {
      normalized = root.ImageHistoryStore.exportRecordCollection(records.map(function (record) {
        return root.ImageProvenance.exportBackupRecord(record);
      }));
    } catch (error) {
      reportJsonExportError('無法安全匯出備份：' + error.message);
      return;
    }
    if (!downloadJsonPayload(normalized, 'history_backup_' + new Date().toISOString().slice(0, 10) + '.json')) {
      return;
    }
    setAppStatus('已匯出全部歷史備份檔與 receipts；保留完整描述，已排除刪除權杖與敏感網址。', 'done');
  }

  function rasterizeHistoryTitle(source, title, position) {
    var image = new Image();
    image.src = source;
    return image.decode().then(function () {
      var width = image.naturalWidth;
      var height = image.naturalHeight;
      if (!width || !height || width > 4096 || height > 4096) {
        throw new Error('此原圖的尺寸超出本機加字範圍。');
      }
      var canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      var context = canvas.getContext('2d');
      if (!context) { throw new Error('此瀏覽器無法繪製標題。'); }
      var padding = Math.max(4, Math.round(width * 0.06));
      var maxTextWidth = width - 4 * padding;
      var fontSize = Math.floor(Math.min(width, height) * 0.12);
      var family = ' "Noto Sans TC", "Microsoft JhengHei", "PingFang TC", sans-serif';
      context.font = 'bold ' + fontSize + 'px' + family;
      var measured = context.measureText(title).width;
      fontSize = Math.min(fontSize, Math.floor(fontSize * maxTextWidth / measured));
      var panelHeight = Math.ceil(fontSize * 1.8);
      if (!measured || fontSize < 12 || panelHeight + 2 * padding > height) {
        throw new Error('標題太長或原圖太小，請縮短標題。');
      }
      var top = position === 'top' ? padding : height - padding - panelHeight;
      context.drawImage(image, 0, 0);
      context.fillStyle = 'rgba(0, 0, 0, 0.78)';
      context.fillRect(padding, top, width - 2 * padding, panelHeight);
      context.font = 'bold ' + fontSize + 'px' + family;
      context.fillStyle = '#fff';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(title, width / 2, top + panelHeight / 2);
      return { image: canvas.toDataURL('image/png'), width: width, height: height };
    });
  }

  function saveHistoryTitle(event) {
    event.preventDefault();
    var button = el('historyTitleSave');
    if (button.disabled) { return; }
    var parent = getSelectedRecord();
    var api = root.ImageProvenance;
    var store = root.ImageHistoryStore;
    var source = api.localOriginalImage(parent);
    var title = el('historyTitleText').value;
    var position = el('historyTitlePosition').value;
    if (!source || !title.trim() || title.length > 24 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(title)) {
      setDetailText('historyTitleStatus', '需要本機原圖和 1–24 字的單行標題。');
      return;
    }
    button.disabled = true;
    setDetailText('historyTitleStatus', '正在本機繪製標題…');
    var outputRecord;
    var parentHasChanged = '原稿或版本已變更，請重新開啟作品後再試。';
    Promise.resolve().then(function () {
      var originalBlob = api.imageBlob(source);
      return Promise.all([rasterizeHistoryTitle(source, title, position), api.sha256(originalBlob)]);
    }).then(function (values) {
      var latest = store.loadRecords();
      var original = store.findRecordById(latest, parent.id);
      if (!original || api.localOriginalImage(original) !== source) { throw new Error(parentHasChanged); }
      var output = values[0];
      var sourceHash = values[1];
      if (output.image.indexOf('data:image/png;base64,') !== 0) { throw new Error('無法輸出 PNG。'); }
      outputRecord = store.createVersionRecord(latest, original, {
        image: output.image, prompt: title, tags: ['本機加字'], width: output.width, height: output.height,
        provider: 'local', model: 'canvas', size: original.size
      });
      var status = original.provenance && original.provenance.output_sha256 === sourceHash
        ? original.provenance.credential.status : 'unsupported';
      return api.createReceipt(outputRecord, { parent: original, operation: 'title_overlay',
        inputs: [{ original_sha256: sourceHash, submitted_sha256: sourceHash, credential_status: status }] });
    }).then(function (receipt) {
      var latest = store.loadRecords();
      var original = store.findRecordById(latest, parent.id);
      if (!receipt.output_sha256) { throw new Error('無法核對新 PNG 的內容。'); }
      if (!original || api.localOriginalImage(original) !== source ||
          (original.provenance && original.provenance.receipt_sha256 || '') !== receipt.parent_receipt_sha256) {
        throw new Error(parentHasChanged);
      }
      var currentVersion = store.createVersionRecord(latest, original, outputRecord);
      if (currentVersion.versionNumber !== outputRecord.versionNumber || currentVersion.versionGroupId !== outputRecord.versionGroupId) {
        throw new Error(parentHasChanged);
      }
      outputRecord.provenance = receipt;
      try {
        // Keep all existing records if the new PNG exceeds the local history capacity.
        records = store.saveRecords([outputRecord].concat(latest), undefined, true);
      } catch (_) { throw new Error('儲存失敗，請先釋出本機歷史空間。'); }
      renderHistoryWall();
      if (selectedRecordId === parent.id) { openHistoryDetail(outputRecord); }
    }).catch(function (error) {
      if (selectedRecordId === parent.id) { setDetailText('historyTitleStatus', error.message || '加字失敗，請再試一次。'); }
    }).then(function () { button.disabled = false; });
  }

  function switchToGenerateTab() {
    if (typeof root.showTab !== 'function' || !root.showTab('generate')) {
      setAppStatus('生成分頁尚未就緒', 'fail');
      return false;
    }
    return true;
  }

  function regenerateHistoryDetail() {
    var record = getSelectedRecord();
    if (!root.ImageGenApp || typeof root.ImageGenApp.setGenerationSettings !== 'function' || typeof root.ImageGenApp.generate !== 'function') {
      setAppStatus('再生功能尚未就緒', 'fail');
      return;
    }
    if (!record) {
      setAppStatus('尚無可再生的作品', 'warn');
      return;
    }
    if (record.model === 'canvas' && record.provider === 'local') { return; }
    if (typeof root.ImageGenApp.isGenerationBusy === 'function' && root.ImageGenApp.isGenerationBusy()) {
      setAppStatus('正在生成或等待重試，請稍候再生', 'warn');
      return;
    }
    if (!switchToGenerateTab()) { return; }
    if (typeof root.ImageGenApp.setNextGenerationSourceRecord === 'function') {
      root.ImageGenApp.setNextGenerationSourceRecord(record.id);
    }
    root.ImageGenApp.setGenerationSettings({
      prompt: toText(record && (record.userPrompt || record.prompt)),
      providerPrompt: toText(record && record.providerPrompt),
      avoid: toText(record && (record.negativePrompt || record.avoid)),
      model: toText(record && record.model) || 'schnell',
      size: toText(record && record.size) || 'square',
      width: record && record.width,
      height: record && record.height,
      steps: record && record.steps,
      cfgScale: record && record.cfgScale,
      seed: 0
    });
    closeHistoryDetail();
    root.ImageGenApp.generate();
  }

  function deleteHistoryRecord(id) {
    var nextRecords;
    if (!root.ImageHistoryStore) { return; }
    nextRecords = safeStore('歷史記錄刪除失敗', function () {
      var deletedRecords = root.ImageHistoryStore.deleteRecord(root.ImageHistoryStore.loadRecords(), id);
      return root.ImageHistoryStore.saveRecords(deletedRecords);
    }, null);
    if (!nextRecords) { return; }
    records = nextRecords;
    delete selectedRecordIds[toText(id)];
    renderHistoryWall();
  }

  function refreshSelectedRecord(recordId) {
    var modal = el('historyDetailModal');
    var refreshedRecord;
    if (!selectedRecordId || selectedRecordId !== toText(recordId) || !modal || modal.hidden) { return; }
    refreshedRecord = getSelectedRecord();
    if (refreshedRecord) {
      openHistoryDetail(refreshedRecord);
    }
  }

  function toggleHistoryFavorite(record) {
    var sourceRecord = normalizeRecordForUi(record);
    var nextRecords;
    if (!root.ImageHistoryStore || typeof root.ImageHistoryStore.toggleFavorite !== 'function') {
      setAppStatus('收藏功能尚未就緒', 'fail');
      return;
    }
    if (!sourceRecord) {
      setAppStatus('找不到可收藏的作品', 'warn');
      return;
    }
    nextRecords = safeStore('收藏狀態儲存失敗', function () {
      var latest = root.ImageHistoryStore.loadRecords();
      var latestRecord = root.ImageHistoryStore.findRecordById(latest, sourceRecord.id);
      // Keep the action shown by the card if another tab already applied it.
      if (!latestRecord || latestRecord.favorite !== sourceRecord.favorite) { return latest; }
      var favoritedRecords = root.ImageHistoryStore.toggleFavorite(latest, sourceRecord.id);
      return root.ImageHistoryStore.saveRecords(favoritedRecords);
    }, null);
    if (!nextRecords) { return; }
    records = nextRecords;
    renderHistoryWall();
    refreshSelectedRecord(sourceRecord.id);
    var updated = root.ImageHistoryStore.findRecordById(records, sourceRecord.id);
    if (!updated) {
      setAppStatus('找不到可收藏的作品', 'warn');
      return;
    }
    setAppStatus(updated.favorite ? '已加入收藏' : '已取消收藏', 'done');
  }

  function saveHistoryTags() {
    var editor = el('historyTagEditor');
    var record = getSelectedRecord();
    var nextRecords;
    if (!editor) {
      setAppStatus('標籤輸入欄位尚未就緒', 'fail');
      return;
    }
    if (!root.ImageHistoryStore || typeof root.ImageHistoryStore.updateRecordTags !== 'function') {
      setAppStatus('標籤功能尚未就緒', 'fail');
      return;
    }
    if (!record) {
      setAppStatus('尚無可儲存標籤的作品', 'warn');
      return;
    }
    nextRecords = safeStore('標籤儲存失敗', function () {
      var latest = root.ImageHistoryStore.loadRecords();
      if (!root.ImageHistoryStore.findRecordById(latest, record.id)) { return latest; }
      var taggedRecords = root.ImageHistoryStore.updateRecordTags(latest, record.id, editor.value);
      return root.ImageHistoryStore.saveRecords(taggedRecords);
    }, null);
    if (!nextRecords) { return; }
    records = nextRecords;
    renderHistoryWall();
    refreshSelectedRecord(record.id);
    if (!root.ImageHistoryStore.findRecordById(records, record.id)) {
      setAppStatus('尚無可儲存標籤的作品', 'warn');
      return;
    }
    setAppStatus('已儲存標籤', 'done');
  }

  function appendMeta(parent, label, value) {
    var item = document.createElement('span');
    var name = document.createElement('span');
    var detail = document.createElement('span');
    item.className = 'history-meta-item';
    name.className = 'history-meta-label';
    name.textContent = label;
    detail.className = 'history-meta-value';
    detail.textContent = value;
    item.appendChild(name);
    item.appendChild(detail);
    parent.appendChild(item);
  }

  function appendMetaRow(parent, fields) {
    var row = document.createElement('span');
    var i;
    row.className = 'history-meta-row';
    for (i = 0; i < fields.length; i += 1) {
      appendMeta(row, fields[i][0], fields[i][1]);
    }
    parent.appendChild(row);
  }

  function installHistoryDateMetaStyle() {
    var style;
    if (!document.head || el('dlHistoryDateMetaStyle')) { return; }
    style = document.createElement('style');
    style.id = 'dlHistoryDateMetaStyle';
    style.textContent = 'body:has(#panel-history:not([hidden])) .history-date{display:block;margin:0;color:var(--muted);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}body:has(#panel-history:not([hidden])) #historyGrid .history-meta{display:grid!important;gap:3px!important;margin-top:2px}body:has(#panel-history:not([hidden])) #historyGrid .history-meta>.history-meta-row::before{content:none!important;margin:0!important}body:has(#panel-history:not([hidden])) #historyGrid .history-meta-row{display:flex;min-width:0;flex-wrap:wrap;column-gap:6px;row-gap:2px;font-size:12px!important;line-height:1.35}body:has(#panel-history:not([hidden])) #historyGrid .history-meta-item{display:inline-flex;min-width:0;align-items:baseline;gap:3px;white-space:nowrap;font-size:12px!important}body:has(#panel-history:not([hidden])) #historyGrid .history-meta-label{color:#675344!important;font-size:12px!important;line-height:18px!important}body:has(#panel-history:not([hidden])) #historyGrid .history-meta-value{color:var(--text)!important;font-size:12px!important;font-weight:600!important;font-variant-numeric:tabular-nums}body:has(#panel-history:not([hidden])) #historyGrid .history-meta-row:nth-child(2) .history-meta-item:first-child .history-meta-value{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}';
    document.head.appendChild(style);
  }

  function historySizeLabel(value) {
    switch (toText(value)) {
      case 'landscape': return '橫向';
      case 'portrait': return '直向';
      default: return '方形';
    }
  }

  function historyDateTimeLabel(value) {
    var date = new Date(toText(value));
    if (isNaN(date.getTime())) { return '時間未記錄'; }
    return new Intl.DateTimeFormat('zh-TW', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(date);
  }

  function installHistoryActionAlignmentStyle() {
    var style;
    if (!document.head) { return; }  // DOM-less test doubles have no <head>
    if (el('dlHistoryActionAlignmentStyle')) { return; }
    style = document.createElement('style');
    style.id = 'dlHistoryActionAlignmentStyle';
    style.textContent = 'body:has(#panel-history:not([hidden])) .history-card .history-actions{margin-top:auto!important}body:has(#panel-history:not([hidden])) .history-card .history-actions .btn:last-child{min-height:44px!important;padding-inline:8px!important;border-color:transparent!important;background:transparent!important;color:var(--muted)!important;text-decoration:underline;text-underline-offset:3px}body:has(#panel-history:not([hidden])) .history-card .history-actions .btn:last-child:hover,body:has(#panel-history:not([hidden])) .history-card .history-actions .btn:last-child:focus-visible{color:var(--danger-ink)!important}body:has(#panel-history:not([hidden])) .history-tag{border-color:var(--line)!important;background:var(--bg)!important;color:var(--muted)!important;font-size:12px!important;font-weight:600!important}@media(max-width:360px){body:has(#panel-history:not([hidden])) .history-card .history-actions{gap:8px!important}}@media(min-width:761px) and (max-width:980px){body:has(#panel-history:not([hidden])) #historyFilters:not([hidden]){display:grid!important;grid-template-columns:minmax(0,1fr) max-content!important;gap:10px!important}body:has(#panel-history:not([hidden])) #historyFilters #historySearch{grid-column:1!important}body:has(#panel-history:not([hidden])) #historyGrid{max-width:none!important;width:100%!important;margin-inline:0!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;justify-content:stretch!important}}@media(min-width:981px){body:has(#panel-history:not([hidden])) #historyGrid{max-width:none!important;width:100%!important;margin-inline:0!important;grid-template-columns:repeat(4,minmax(0,1fr))!important;justify-content:stretch!important}}@media(min-width:1600px){body:has(#panel-history:not([hidden])) #historyGrid{grid-template-columns:repeat(5,minmax(0,1fr))!important}}';
    style.textContent += '@media(min-width:361px) and (max-width:760px){body:has(#panel-history:not([hidden])) #historyFilters:not([hidden]){display:grid!important;grid-template-columns:minmax(0,1fr) 88px max-content!important;gap:8px!important;align-items:center!important}body:has(#panel-history:not([hidden])) #historyFilters #historySearch{grid-column:1!important;min-width:0!important;width:100%!important}body:has(#panel-history:not([hidden])) #historyFilters .history-advanced-filters:not([open]){grid-column:2!important;min-width:0!important;width:88px!important}body:has(#panel-history:not([hidden])) #historyFilters .history-advanced-filters>summary{min-height:44px!important;white-space:nowrap!important}body:has(#panel-history:not([hidden])) #historyFilters #selectVisibleHistory{grid-column:3!important;justify-self:end!important;white-space:nowrap!important;min-height:44px!important;padding-inline:8px!important}}';
    style.textContent += '@media(min-width:761px){body:has(#panel-history:not([hidden])) #historyFilters:not([hidden]){display:grid!important;grid-template-columns:minmax(0,1fr) max-content max-content!important;gap:24px!important;align-items:center!important}body:has(#panel-history:not([hidden])) #historyFilters #historySearch{grid-column:1!important;min-width:0!important;width:100%!important}body:has(#panel-history:not([hidden])) #historyFilters .history-advanced-filters:not([open]){grid-column:2!important;min-width:0!important;justify-self:start!important}body:has(#panel-history:not([hidden])) #historyFilters #selectVisibleHistory{grid-column:3!important;justify-self:start!important;min-height:44px!important;white-space:nowrap!important}}';
    style.textContent += 'body:has(#panel-history:not([hidden])) #historyFilters[hidden]{display:none!important}';
    style.textContent += 'body:has(#panel-history:not([hidden])) #selectVisibleHistory{display:inline-flex!important;align-items:center!important;gap:4px!important}body:has(#panel-history:not([hidden])) #selectVisibleHistory::before{content:"";box-sizing:border-box;display:inline-block;flex:0 0 12px;width:12px;height:12px;border:1px solid currentColor;border-radius:2px}';
    style.textContent += '@media(min-width:361px) and (max-width:760px){body:has(#panel-history:not([hidden])) #historyFilters:not([hidden]){column-gap:4px!important}body:has(#panel-history:not([hidden])) #historyFilters #selectVisibleHistory{padding-inline:4px!important}}';
    document.head.appendChild(style);
  }

  function installHistorySelectionStyle() {
    var style;
    if (!document.head) { return; }  // DOM-less test doubles have no <head>
    if (el('dlHistorySelectionStyle')) { return; }
    style = document.createElement('style');
    style.id = 'dlHistorySelectionStyle';
    style.textContent = 'body:has(#panel-history:not([hidden])) .history-select{top:9px!important;left:9px!important;appearance:none!important;width:44px!important;height:44px!important;border:1px solid var(--line-2)!important;border-radius:50%!important;background:rgba(250,245,238,.68)!important;box-shadow:0 1px 3px rgba(59,50,41,.08)!important}body:has(#panel-history:not([hidden])) .history-select::before{inset:-2px!important}body:has(#panel-history:not([hidden])) .history-select::after{content:"";position:absolute;left:15px;top:15px;width:10px;height:10px;border:1.5px solid var(--text);border-radius:2px}body:has(#panel-history:not([hidden])) .history-select:checked{background:var(--accent-2)!important;border-color:var(--accent-2)!important}body:has(#panel-history:not([hidden])) .history-select:checked::after{left:17px;top:13px;width:7px;height:12px;border:solid #fff;border-width:0 2px 2px 0;border-radius:0;transform:rotate(45deg)}body:has(#panel-history:not([hidden])) .history-card-favorite{top:9px!important;right:9px!important;width:44px!important;height:44px!important;background:rgba(250,245,238,.68)!important;box-shadow:0 1px 3px rgba(59,50,41,.08)!important}body:has(#panel-history:not([hidden])) .history-card-favorite.is-active{background:rgba(249,238,211,.72)!important;color:var(--sun-ink)!important;border-color:var(--sun-line)!important}body:has(#panel-history:not([hidden])) .history-card-favorite:focus-visible{outline:2px solid var(--text);outline-offset:3px}body:has(#panel-history:not([hidden])) .history-select:focus-visible{outline:2px solid var(--accent-2);outline-offset:3px}';
    document.head.appendChild(style);
  }

  function createHistoryCard(record) {
    var card = document.createElement('article');
    var select = document.createElement('input');
    var thumb = document.createElement('img');
    var body = document.createElement('div');
    var dateLabel = document.createElement('time');
    var prompt = document.createElement('p');
    var meta = document.createElement('div');
    var tagList = renderTagList(record);
    var actions = document.createElement('div');
    var favorite = makeButton(record.favorite ? '★' : '☆', 'history-card-favorite' + (record.favorite ? ' is-active' : ''));
    var detail = makeButton('詳情', 'btn secondary');
    var remove = makeButton('刪除', 'btn secondary');

    card.className = 'history-card';
    select.type = 'checkbox';
    select.className = 'history-select';
    select.checked = selectedRecordIds[toText(record.id)] === true;
    select.setAttribute('aria-label', '選取這筆歷史作品');
    favorite.setAttribute('aria-label', record.favorite ? '取消收藏' : '加入收藏');
    favorite.setAttribute('aria-pressed', record.favorite ? 'true' : 'false');
    favorite.title = record.favorite ? '取消收藏' : '加入收藏';
    thumb.className = 'history-thumb';
    thumb.addEventListener('load', function () {
      if (thumb.naturalHeight > thumb.naturalWidth) {
        thumb.style.objectPosition = 'center 10%';
      }
    });
    thumb.src = toText(record.thumbnail || record.image);
    thumb.alt = 'history image';
    body.className = 'history-body';
    dateLabel.className = 'history-date';
    dateLabel.dateTime = toText(record.createdAt);
    dateLabel.textContent = historyDateTimeLabel(record.createdAt);
    prompt.className = 'history-prompt';
    prompt.textContent = toText(record.providerPrompt || record.prompt);
    meta.className = 'history-meta';
    appendMetaRow(meta, [['畫質', qualityLabel(record)], ['比例', historySizeLabel(record.size)]]);
    appendMetaRow(meta, [['Seed', String(record.seed || 0)], ['來源', toText(record.provider) || '未記錄']]);
    actions.className = 'history-actions';

    card.addEventListener('click', function () { openHistoryDetail(record); });
    select.addEventListener('click', function (event) {
      event.stopPropagation();
    });
    select.addEventListener('change', function () {
      toggleHistorySelection(record, select.checked);
    });
    favorite.addEventListener('click', function (event) {
      event.stopPropagation();
      toggleHistoryFavorite(record);
    });
    detail.addEventListener('click', function (event) {
      event.stopPropagation();
      openHistoryDetail(record);
    });
    remove.addEventListener('click', function (event) {
      event.stopPropagation();
      if (confirmAction('確定要刪除這張作品嗎？此動作無法復原（雲端作品不受影響）。')) {
        deleteHistoryRecord(record.id);
      }
    });

    actions.appendChild(detail);
    actions.appendChild(remove);
    body.appendChild(prompt);
    body.appendChild(dateLabel);
    body.appendChild(meta);
    if (tagList) {
      body.appendChild(tagList);
    }
    body.appendChild(actions);
    card.appendChild(select);
    card.appendChild(favorite);
    card.appendChild(thumb);
    card.appendChild(body);
    return card;
  }

  function renderHistoryWall() {
    var grid = el('historyGrid');
    var empty;
    var startButton;
    var visibleRecords = [];
    var i;

    if (!grid) { return; }
    clearNode(grid);
    installHistoryDateMetaStyle();

    // 更新歷史分頁上的數量徽章（總數，與篩選無關）。
    if (typeof root.setHistoryCount === 'function') { root.setHistoryCount(records.length); }
    renderCloudLibrary();
    if (!records.length) {
      empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '尚無歷史記錄。成功生成圖片後會出現在這裡。';
      startButton = document.createElement('button');
      startButton.type = 'button';
      startButton.id = 'historyEmptyGenerate';
      startButton.className = 'btn primary history-empty-cta';
      startButton.textContent = '去生成第一張';
      startButton.addEventListener('click', function () {
        if (typeof root.showTab === 'function') { root.showTab('generate'); }
        if (typeof root.scrollToComposerAndFocus === 'function') {
          root.scrollToComposerAndFocus();
        } else if (el('plainPrompt')) {
          el('plainPrompt').focus();
        }
      });
      empty.appendChild(startButton);
      grid.appendChild(empty);
      updateBatchToolbar();
      return;
    }

    for (i = 0; i < records.length; i += 1) {
      if (recordMatchesFilters(records[i])) {
        visibleRecords.push(records[i]);
      }
    }

    if (!visibleRecords.length) {
      empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '沒有符合篩選條件的歷史記錄。';
      grid.appendChild(empty);
      updateBatchToolbar();
      return;
    }

    for (i = 0; i < visibleRecords.length; i += 1) {
      grid.appendChild(createHistoryCard(visibleRecords[i]));
    }
    updateBatchToolbar();
  }

  function loadHistoryWall() {
    if (!root.ImageHistoryStore) {
      records = [];
      renderHistoryWall();
      return;
    }
    records = safeStore('歷史記錄讀取失敗', function () {
      return root.ImageHistoryStore.loadRecords();
    }, []);
    renderHistoryWall();
    records.slice().sort(function (left, right) {
      return left.createdAt.localeCompare(right.createdAt) || left.versionNumber - right.versionNumber;
    }).forEach(function (record) {
      var receipt = record.provenance;
      if (!receipt || receipt.receipt_sha256 || pendingReceipts[record.id]) { return; }
      record.providerProvenance = { model_id: receipt.model, steps: receipt.settings.steps,
        cfg_scale: receipt.settings.cfg, model_revision: receipt.provider_provenance.model_revision };
      queueReceipt(record, { inputs: receipt.inputs, sourceRecordIds: receipt.source_record_ids,
        operation: receipt.settings.mode, buildVersion: receipt.build_version });
    });
  }

  function clearHistoryWall() {
    var nextRecords;
    if (!root.ImageHistoryStore) { return; }
    if (root.ImageHistoryStore.loadRecords().length && !confirmAction('確定要清空全部歷史記錄嗎？此動作無法復原。')) {
      setAppStatus('已取消清空歷史', 'warn');
      return;
    }
    nextRecords = safeStore('歷史記錄清除失敗', function () {
      return root.ImageHistoryStore.clearRecords();
    }, null);
    if (!nextRecords) { return; }
    records = nextRecords;
    selectedRecordIds = {};
    renderHistoryWall();
    setAppStatus('已清空歷史記錄', 'done');
  }

  function deleteSelectedHistoryRecords() {
    var ids = getSelectedRecordIds();
    var nextRecords;
    if (!ids.length) {
      setAppStatus('尚未選取要刪除的歷史作品', 'warn');
      return;
    }
    if (!root.ImageHistoryStore || typeof root.ImageHistoryStore.deleteRecords !== 'function') {
      setAppStatus('批次刪除功能尚未就緒', 'fail');
      return;
    }
    if (!confirmAction('確定要刪除已選取的 ' + String(ids.length) + ' 筆歷史作品嗎？此動作無法復原。')) {
      setAppStatus('已取消批次刪除', 'warn');
      return;
    }
    nextRecords = safeStore('批次刪除歷史記錄失敗', function () {
      var deletedRecords = root.ImageHistoryStore.deleteRecords(root.ImageHistoryStore.loadRecords(), ids);
      return root.ImageHistoryStore.saveRecords(deletedRecords);
    }, null);
    if (!nextRecords) { return; }
    records = nextRecords;
    selectedRecordIds = {};
    renderHistoryWall();
    setAppStatus('已刪除選取的歷史作品', 'done');
  }

  function addGeneratedRecord(event) {
    if (!root.ImageHistoryStore || !event || !event.detail) { return; }
    var detail = copyRecord(event.detail);
    var sourceRecordId = toText(detail.sourceRecordId);
    var inputs = detail.provenanceInputs || [];
    var sourceIds = sourceRecordId ? [sourceRecordId] : [];
    // The tab may have been open while another tab saved or removed artwork.
    records = root.ImageHistoryStore.loadRecords();
    records.forEach(function (record) {
      if (record.provenance && inputs.some(function (input) { return input.original_sha256 === record.provenance.output_sha256; }) && sourceIds.indexOf(record.id) < 0) {
        sourceIds.push(record.id);
      }
    });
    sourceRecordId = sourceIds[0] || '';
    var parentRecord = sourceRecordId ? root.ImageHistoryStore.findRecordById(records, sourceRecordId) : null;
    var recordToAdd;
    var options = { parent: parentRecord, inputs: inputs, sourceRecordIds: sourceIds,
      operation: detail.operation === 'edit' ? 'edit' : (sourceRecordId ? 'regenerate' : 'generate') };
    try {
      recordToAdd = root.ImageHistoryStore.normalizeRecord(detail);
      if (sourceRecordId && parentRecord && typeof root.ImageHistoryStore.createVersionRecord === 'function') {
        recordToAdd = root.ImageHistoryStore.createVersionRecord(records, parentRecord, detail);
      }
      recordToAdd.providerProvenance = detail.providerProvenance;
      // Preserve the successful artwork synchronously, before optional SDK/network work.
      recordToAdd.provenance = root.ImageProvenance.pendingReceipt(recordToAdd, options);
      records = root.ImageHistoryStore.saveRecords(root.ImageHistoryStore.addRecord(records, recordToAdd));
      renderHistoryWall();
    } catch (error) {
      setAppStatus('歷史儲存失敗；請先下載圖片。', 'fail');
      return;
    }
    return queueReceipt(recordToAdd, options);
  }

  function queueReceipt(recordToAdd, options) {
    var originalImage = recordToAdd.image;
    var originalContent = root.ImageProvenance.localOriginalImage(recordToAdd) || originalImage;
    pendingReceipts[recordToAdd.id] = true;
    // Finish in version order and reread storage after asynchronous inspection:
    // another tab may have removed/replaced this record or changed its metadata.
    receiptWrites = receiptWrites.then(function () {
      records = root.ImageHistoryStore.loadRecords();
      options.parent = recordToAdd.sourceRecordId ? root.ImageHistoryStore.findRecordById(records, recordToAdd.sourceRecordId) : null;
      if (!root.ImageHistoryStore.findRecordById(records, recordToAdd.id)) { return; }
      return root.ImageProvenance.resolveOutputImage(root.ImageProvenance.localOriginalImage(recordToAdd) || recordToAdd.image).catch(function () {
        return recordToAdd.image; // Unreadable CORS/remote output stays explicitly unsupported.
      }).then(function (image) {
        recordToAdd.image = image;
        return root.ImageProvenance.createReceipt(recordToAdd, options);
      }).then(function (receipt) {
        records = root.ImageHistoryStore.loadRecords();
        var current = root.ImageHistoryStore.findRecordById(records, recordToAdd.id);
        var currentContent = current && (root.ImageProvenance.localOriginalImage(current) || current.image);
        if (!current || current.image !== originalImage || currentContent !== originalContent || (current.provenance && current.provenance.receipt_sha256)) {
          renderHistoryWall();
          return; // Preserve deletion, newer output, or another tab's completed receipt.
        }
        records = root.ImageHistoryStore.saveRecords(root.ImageHistoryStore.updateRecord(records, recordToAdd.id,
          { image: recordToAdd.image, thumbnail: recordToAdd.image, provenance: receipt }));
        renderHistoryWall();
        refreshSelectedRecord(recordToAdd.id);
        document.dispatchEvent(new CustomEvent('imagegen:receipt-saved', { detail: { id: recordToAdd.id } }));
      });
    }).catch(function () { setAppStatus('來源 receipt 或歷史儲存失敗；請先下載圖片。', 'fail'); }).then(function () {
      delete pendingReceipts[recordToAdd.id];
    });
    return receiptWrites;
  }

  function reloadHistoryAfterRecordUpdate(event) {
    var recordId = toText(event && event.detail && event.detail.id);
    var refreshedRecord;
    loadHistoryWall();
    if (recordId && selectedRecordId === recordId && el('historyDetailModal') && !el('historyDetailModal').hidden) {
      refreshedRecord = getSelectedRecord();
      if (refreshedRecord) {
        openHistoryDetail(refreshedRecord);
      }
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var clearHistory = el('clearHistory');
    var closeDetail = el('closeHistoryDetail');
    var detailModal = el('historyDetailModal');
    var downloadDetail = el('downloadHistoryDetail');
    var copyPrompt = el('copyHistoryPrompt');
    var copyShare = el('copyHistoryShareText');
    var exportJson = el('exportHistoryJson');
    var exportAllJson = el('exportAllHistoryJson');
    var regenerateDetail = el('regenerateHistoryDetail');
    var useCompositionDetail = el('useCompositionDetail');
    var historySearch = el('historySearch');
    var historyModelFilter = el('historyModelFilter');
    var historySizeFilter = el('historySizeFilter');
    var historyDateFrom = el('historyDateFrom');
    var historyDateTo = el('historyDateTo');
    var historyFavoritesOnly = el('historyFavoritesOnly');
    var historyCloudOnly = el('historyCloudOnly');
    var selectVisible = el('selectVisibleHistory');
    var historyFilters = el('historyFilters');
    var deleteSelected = el('deleteSelectedHistory');
    var clearSelection = el('clearHistorySelection');
    var saveTags = el('saveHistoryTags');
    loadHistoryWall();
    if (selectVisible && historyFilters && selectVisible.parentNode !== historyFilters) {
      historyFilters.appendChild(selectVisible);
      selectVisible.style.justifySelf = 'start';
      selectVisible.classList.add('history-select-visible-with-icon');
      historyFilters.setAttribute('aria-label', '歷史篩選與批次選取');
    }
    if (clearHistory) {
      clearHistory.addEventListener('click', clearHistoryWall);
    }
    if (closeDetail) {
      closeDetail.addEventListener('click', closeHistoryDetail);
    }
    if (detailModal) {
      detailModal.addEventListener('click', function (event) {
        if (event.target === detailModal) {
          closeHistoryDetail();
        }
      });
    }
    if (downloadDetail) {
      downloadDetail.addEventListener('click', function () { downloadHistoryImage(getSelectedRecord()); });
    }
    if (copyPrompt) {
      copyPrompt.addEventListener('click', function () { copyHistoryPrompt(getSelectedRecord()); });
    }
    if (copyShare) {
      copyShare.addEventListener('click', copyHistoryShareText);
    }
    if (exportJson) {
      exportJson.addEventListener('click', exportHistoryJson);
    }
    if (exportAllJson) {
      exportAllJson.addEventListener('click', exportAllHistoryJson);
    }
    if (el('downloadHistoryReceipt')) { el('downloadHistoryReceipt').addEventListener('click', downloadReceipt); }
    if (el('historyTitleForm')) { el('historyTitleForm').addEventListener('submit', saveHistoryTitle); }
    if (regenerateDetail) {
      regenerateDetail.addEventListener('click', regenerateHistoryDetail);
    }
    if (useCompositionDetail) {
      useCompositionDetail.addEventListener('click', function () {
        var record = getSelectedRecord();
        if (!record) { return; }
        if (root.ImageGenApp && typeof root.ImageGenApp.lockCompositionFromRecord === 'function') {
          if (!switchToGenerateTab()) { return; }
          if (root.ImageGenApp.lockCompositionFromRecord(record)) {
            closeHistoryDetail();
          }
        }
      });
    }
    var useEditReference = el('useHistoryEditReference');
    if (useEditReference) {
      useEditReference.addEventListener('click', function () {
        var record = getSelectedRecord();
        if (!record || useEditReference.disabled) { return; }
        useEditReference.disabled = true;
        root.ImageFeatureLoader.load('edit').then(function () {
          return root.ImageEdit.addHistoryReference(record.id);
        }).then(function () {
          if (selectedRecordId === record.id) {
            closeHistoryDetail();
            if (root.showTab('edit')) { el('editPrompt').focus(); }
          }
        }).catch(function (error) {
          root.ImageGenApp.showToast(error.message || '無法加入歷史參考圖。', 'warn');
        }).then(function () { useEditReference.disabled = false; });
      });
    }
    if (historySearch) {
      historySearch.addEventListener('input', applyHistoryFilters);
    }
    if (historyModelFilter) {
      historyModelFilter.addEventListener('change', applyHistoryFilters);
    }
    if (historySizeFilter) {
      historySizeFilter.addEventListener('change', applyHistoryFilters);
    }
    if (historyDateFrom) {
      historyDateFrom.addEventListener('change', applyHistoryFilters);
    }
    if (historyDateTo) {
      historyDateTo.addEventListener('change', applyHistoryFilters);
    }
    if (historyFavoritesOnly) {
      historyFavoritesOnly.addEventListener('change', applyHistoryFilters);
    }
    if (historyCloudOnly) {
      historyCloudOnly.addEventListener('change', applyHistoryFilters);
    }
    if (selectVisible) {
      selectVisible.addEventListener('click', selectVisibleHistory);
    }
    if (deleteSelected) {
      deleteSelected.addEventListener('click', deleteSelectedHistoryRecords);
    }
    if (clearSelection) {
      clearSelection.addEventListener('click', clearHistorySelection);
    }
    if (saveTags) {
      saveTags.addEventListener('click', saveHistoryTags);
    }
    installHistoryActionAlignmentStyle();
    installHistorySelectionStyle();
    applyHistoryFilters();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && el('historyDetailModal') && !el('historyDetailModal').hidden) {
      closeHistoryDetail();
    }
  });
  document.addEventListener('imagegen:generated', addGeneratedRecord);
  document.addEventListener('history-record-updated', reloadHistoryAfterRecordUpdate);

  root.ImageHistoryWall = {
    render: renderHistoryWall,
    downloadHistoryImage: downloadHistoryImage,
    regenerateHistoryImage: regenerateHistoryImage,
    openHistoryDetail: openHistoryDetail,
    closeHistoryDetail: closeHistoryDetail,
    renderVersionList: renderVersionList,
    buildShareText: buildShareText,
    copyHistoryShareText: copyHistoryShareText,
    exportHistoryJson: exportHistoryJson,
    exportAllHistoryJson: exportAllHistoryJson,
    regenerateHistoryDetail: regenerateHistoryDetail,
    recordMatchesFilters: recordMatchesFilters,
    applyHistoryFilters: applyHistoryFilters,
    selectVisibleHistory: selectVisibleHistory,
    clearHistorySelection: clearHistorySelection,
    deleteSelectedHistoryRecords: deleteSelectedHistoryRecords,
    toggleHistoryFavorite: toggleHistoryFavorite,
    saveHistoryTags: saveHistoryTags,
    renderCloudLinks: renderCloudLinks,
    renderCloudLibrary: renderCloudLibrary,
    getCloudRecords: getCloudRecords,
    reloadHistoryAfterRecordUpdate: reloadHistoryAfterRecordUpdate,
    renderTagList: renderTagList
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);

