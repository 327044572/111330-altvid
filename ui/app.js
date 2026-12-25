/**
 * Kick与Rumble海外长视频下载器前端交互逻辑。
 */

(async () => {
  'use strict';

  const { $, h, clear } = Kit;
  await Kit.init();

  const showView = Kit.tabs(document);
  const state = {
    platforms: [],
    parsed: [],       // { ok, item, selected, chosenQuality, entriesSelected: Set<number>, error, url, platformName }
    settings: {}
  };

  // ---------------- 6 平台徽章条 ----------------

  async function renderPlatforms() {
    const res = await Kit.invoke('platforms');
    const list = (res && res.platforms) || [];
    state.platforms = list;
    const strip = $('#platform-strip');
    clear(strip);
    for (const p of list) {
      strip.append(h('div', { class: 'av-plat-pill' },
        h('div', { class: 'av-plat-head' },
          h('span', { class: 'av-dot', style: { background: p.color } }),
          h('span', null, p.name)),
        h('div', { class: 'av-plat-caps', title: (p.capabilities || []).join(' · ') },
          (p.capabilities || []).join(' · '))));
    }
  }

  // ---------------- 顶部快捷 Cookie / 账号栏 ----------------

  const quickAccountSelect = $('#quick-account');

  function renderQuickAccount(accState) {
    if (!accState) return;
    clear(quickAccountSelect);
    quickAccountSelect.append(h('option', { value: 'none' }, '匿名（不使用 Cookie）'));
    if (accState.login) {
      const label = accState.login.loggedIn
        ? `插件 Cookie：${accState.login.name || '已导入/已登录'}`
        : '插件内登录（未登录）';
      quickAccountSelect.append(h('option', { value: 'plugin' }, label));
    }
    for (const acc of accState.accounts || []) {
      quickAccountSelect.append(h('option', { value: acc.id }, `保持器：${acc.name}${acc.platform ? ` · ${acc.platform}` : ''}`));
    }
    quickAccountSelect.value = accState.source || 'none';
  }

  quickAccountSelect.addEventListener('change', () => {
    Kit.invoke('kit:settings.set', { accountSource: quickAccountSelect.value })
      .then(() => Kit.toast('已切换登录态来源', 'ok', 1400))
      .catch(Kit.handleError);
  });

  $('#btn-quick-import-cookie').addEventListener('click', () => Kit.busy($('#btn-quick-import-cookie'), async () => {
    const r = await Kit.invoke('kit:login.import');
    if (!r || r.canceled) return;
    renderQuickAccount(r.state);
    Kit.toast(`已导入 ${r.imported} 条 Cookie`, 'ok');
  }));

  $('#btn-open-settings').addEventListener('click', () => showView('settings'));

  // ---------------- 实时链接识别 ----------------

  const urlInput = $('#url-input');
  const detectedBar = $('#detected-bar');
  let detectTimer = null;

  async function updateDetectedPreview() {
    const text = urlInput.value.trim();
    if (!text) {
      detectedBar.classList.add('kit-hidden');
      clear(detectedBar);
      return;
    }
    try {
      const res = await Kit.invoke('detect', { text });
      const items = (res && res.items) || [];
      clear(detectedBar);
      if (!items.length) {
        detectedBar.classList.add('kit-hidden');
        return;
      }
      detectedBar.classList.remove('kit-hidden');
      detectedBar.append(h('span', { class: 'kit-secondary' }, `已识别 ${items.length} 条链接：`));
      const grouped = new Map();
      for (const it of items) {
        const key = `${it.platform}:${it.kind}`;
        const cur = grouped.get(key) || { info: it.info, kindLabel: it.kindLabel, n: 0 };
        cur.n += 1;
        grouped.set(key, cur);
      }
      for (const { info, kindLabel, n } of grouped.values()) {
        detectedBar.append(h('span', {
          class: 'av-badge-plat',
          style: { background: info.color || '#4f46e5', color: info.textColor || '#ffffff' }
        }, `${info.name} ${kindLabel} ×${n}`));
      }
    } catch (e) { /* 输入过程中静默忽略 */ }
  }

  urlInput.addEventListener('input', () => {
    clearTimeout(detectTimer);
    detectTimer = setTimeout(updateDetectedPreview, 180);
  });

  $('#btn-paste').addEventListener('click', async () => {
    try {
      const text = await Kit.invoke('kit:clipboard.read');
      if (!text.trim()) {
        Kit.toast('剪贴板为空', 'warn');
        return;
      }
      urlInput.value = urlInput.value.trim() ? `${urlInput.value.trim()}\n${text.trim()}` : text.trim();
      await updateDetectedPreview();
    } catch (err) {
      Kit.handleError(err);
    }
  });

  $('#btn-clear').addEventListener('click', () => {
    urlInput.value = '';
    detectedBar.classList.add('kit-hidden');
    clear(detectedBar);
  });

  // ---------------- 解析结果与频道选集渲染 ----------------

  const resultsCard = $('#results-card');
  const resultsList = $('#results-list');
  const resultsSummary = $('#results-summary');
  const chkSelectAll = $('#chk-select-all');
  const btnDownloadSelected = $('#btn-download-selected');

  function countDownloadableSelected() {
    let count = 0;
    for (const r of state.parsed) {
      if (!r.ok || !r.item) continue;
      if (r.item.isPlaylist && Array.isArray(r.item.entries) && r.item.entries.length > 0) {
        count += r.entriesSelected.size;
      } else if (r.selected) {
        count += 1;
      }
    }
    return count;
  }

  function updateSelectedCounter() {
    const count = countDownloadableSelected();
    btnDownloadSelected.textContent = `下载所选 (${count})`;
    btnDownloadSelected.disabled = count === 0;
    const valid = state.parsed.filter((r) => r.ok);
    const allChecked = valid.length > 0 && valid.every((r) => {
      if (r.item && r.item.isPlaylist && Array.isArray(r.item.entries) && r.item.entries.length > 0) {
        return r.entriesSelected.size === r.item.entries.length;
      }
      return r.selected;
    });
    chkSelectAll.checked = allChecked;
  }

  function buildDownloadItemsFromEntries(targetRecords) {
    const items = [];
    for (const rec of targetRecords) {
      if (!rec.ok || !rec.item) continue;
      const it = rec.item;
      if (it.isPlaylist && Array.isArray(it.entries) && it.entries.length > 0) {
        for (const sub of it.entries) {
          if (!rec.entriesSelected.has(sub.index)) continue;
          items.push({
            key: sub.key,
            url: sub.url,
            title: sub.title,
            platform: sub.platform || it.platform,
            platformName: sub.platformName || it.platformName,
            cover: sub.cover || it.cover || '',
            quality: rec.chosenQuality || ''
          });
        }
      } else if (rec.selected) {
        items.push({
          key: it.key,
          url: it.url,
          title: it.title,
          platform: it.platform,
          platformName: it.platformName,
          cover: it.cover || '',
          isPlaylist: !!it.isPlaylist,
          playlistRange: $('#opt-range').value.trim(),
          quality: rec.chosenQuality || ''
        });
      }
    }
    return items;
  }

  function renderResults() {
    clear(resultsList);
    if (!state.parsed.length) {
      resultsCard.classList.add('kit-hidden');
      updateSelectedCounter();
      return;
    }
    resultsCard.classList.remove('kit-hidden');
    const okCount = state.parsed.filter((r) => r.ok).length;
    resultsSummary.textContent = `共 ${state.parsed.length} 条，成功 ${okCount} 条`;

    for (const rec of state.parsed) {
      if (!rec.ok) {
        resultsList.append(h('div', { class: 'av-item is-error' },
          h('div', { class: 'av-item-body' },
            h('div', { class: 'av-item-title-row' },
              h('span', { class: 'kit-badge danger' }, rec.platformName || '解析失败'),
              h('span', { class: 'kit-ellipsis kit-mono' }, rec.url || '')),
            h('div', { class: 'kit-job-error' }, rec.error || '解析失败')),
          h('button', {
            class: 'kit-btn sm ghost',
            onClick: () => {
              state.parsed = state.parsed.filter((x) => x !== rec);
              renderResults();
            }
          }, '移除')));
        continue;
      }

      const it = rec.item;
      const hasExpandedEntries = it.isPlaylist && Array.isArray(it.entries) && it.entries.length > 0;

      const mainCheckbox = h('input', {
        type: 'checkbox',
        checked: hasExpandedEntries ? rec.entriesSelected.size === it.entries.length : rec.selected,
        onChange: (e) => {
          if (hasExpandedEntries) {
            rec.entriesSelected.clear();
            if (e.target.checked) {
              for (const sub of it.entries) rec.entriesSelected.add(sub.index);
            }
            renderResults();
          } else {
            rec.selected = e.target.checked;
            updateSelectedCounter();
          }
        }
      });

      const thumb = it.cover
        ? h('img', { class: 'av-thumb', src: it.cover, referrerpolicy: 'no-referrer', alt: '' })
        : h('div', { class: 'av-thumb' }, it.platformName || it.platform);

      const metaBadges = [
        h('span', {
          class: 'av-badge-plat',
          style: { background: it.color || '#4f46e5', color: it.textColor || '#ffffff' }
        }, it.platformName || it.platform),
        h('span', { class: 'kit-badge' }, it.kindLabel || '视频')
      ];
      if (it.author) metaBadges.push(h('span', null, it.author));
      if (it.duration) metaBadges.push(h('span', null, Kit.formatDuration(it.duration)));
      if (it.isPlaylist) {
        metaBadges.push(h('span', { class: 'kit-badge brand' },
          hasExpandedEntries ? `已展开 ${it.entries.length} 集` : `按范围 ${$('#opt-range').value.trim() || '1-20'} 批量下载`));
      }
      if (Array.isArray(it.subtitles) && it.subtitles.length) {
        metaBadges.push(h('span', { class: 'kit-badge info' }, `字幕：${it.subtitles.slice(0, 4).join(', ')}`));
      }

      // 单条独立清晰度覆盖
      const qSelect = h('select', { class: 'kit-select' });
      qSelect.append(h('option', { value: '' }, '跟随顶部画质'));
      qSelect.append(h('option', { value: '4k' }, '4K (2160P)'));
      qSelect.append(h('option', { value: '1080p' }, '1080P'));
      qSelect.append(h('option', { value: '720p' }, '720P'));
      qSelect.append(h('option', { value: '480p' }, '480P'));
      qSelect.append(h('option', { value: 'audio' }, '仅音频 MP3'));
      qSelect.value = rec.chosenQuality || '';
      qSelect.addEventListener('change', () => { rec.chosenQuality = qSelect.value; });

      // 频道/播放列表展开选集列表
      let playlistBox = null;
      if (hasExpandedEntries) {
        playlistBox = h('div', { class: 'av-playlist-box' },
          h('div', { class: 'av-playlist-bar' },
            h('strong', null, `已选 ${rec.entriesSelected.size} / ${it.entries.length} 集`),
            h('span', { class: 'kit-spacer' }),
            h('button', {
              type: 'button',
              class: 'kit-btn sm ghost',
              onClick: () => {
                rec.entriesSelected = new Set(it.entries.map((s) => s.index));
                renderResults();
              }
            }, '全选本列表'),
            h('button', {
              type: 'button',
              class: 'kit-btn sm ghost',
              onClick: () => {
                rec.entriesSelected.clear();
                renderResults();
              }
            }, '清空选择')),
          ...it.entries.map((sub) => h('label', { class: 'av-playlist-row' },
            h('input', {
              type: 'checkbox',
              checked: rec.entriesSelected.has(sub.index),
              onChange: (e) => {
                if (e.target.checked) rec.entriesSelected.add(sub.index);
                else rec.entriesSelected.delete(sub.index);
                renderResults();
              }
            }),
            h('span', { class: 'av-playlist-idx' }, `#${sub.index}`),
            h('span', { class: 'kit-ellipsis kit-grow', title: sub.title }, sub.title || sub.id),
            sub.duration ? h('span', { class: 'kit-muted' }, Kit.formatDuration(sub.duration)) : null)));
      }

      const dlBtn = h('button', {
        class: 'kit-btn sm primary',
        onClick: () => enqueueItems(buildDownloadItemsFromEntries([rec]), dlBtn)
      }, '加入队列');

      resultsList.append(h('div', { class: 'av-item' },
        h('label', { class: 'kit-check', style: { paddingTop: '4px' } }, mainCheckbox),
        thumb,
        h('div', { class: 'av-item-body' },
          h('div', { class: 'av-item-title-row' },
            h('div', { class: 'av-item-title', title: it.title }, it.title || it.id)),
          h('div', { class: 'av-item-meta' }, metaBadges),
          it.description ? h('div', { class: 'kit-muted kit-ellipsis', title: it.description, style: { fontSize: '12px' } }, it.description) : null,
          playlistBox),
        h('div', { class: 'av-item-controls' },
          qSelect,
          h('div', { class: 'kit-row', style: { gap: '6px' } },
            dlBtn,
            h('button', {
              class: 'kit-btn sm ghost',
              onClick: () => Kit.invoke('kit:open.external', { url: it.url }).catch(Kit.handleError)
            }, '原链接')))));
    }

    updateSelectedCounter();
  }

  chkSelectAll.addEventListener('change', () => {
    for (const r of state.parsed) {
      if (!r.ok || !r.item) continue;
      if (r.item.isPlaylist && Array.isArray(r.item.entries) && r.item.entries.length > 0) {
        r.entriesSelected.clear();
        if (chkSelectAll.checked) {
          for (const sub of r.item.entries) r.entriesSelected.add(sub.index);
        }
      } else {
        r.selected = chkSelectAll.checked;
      }
    }
    renderResults();
  });

  // ---------------- 解析与加入下载队列 ----------------

  const btnParse = $('#btn-parse');
  btnParse.addEventListener('click', () => Kit.busy(btnParse, async () => {
    const text = urlInput.value.trim();
    if (!text) {
      Kit.toast('请先粘贴视频或频道链接', 'warn');
      return;
    }
    const res = await Kit.invoke('parse', {
      text,
      proxy: $('#quick-proxy').value.trim(),
      playlistRange: $('#opt-range').value.trim()
    });
    state.parsed = (res.results || []).map((r) => {
      const entries = (r.item && Array.isArray(r.item.entries)) ? r.item.entries : [];
      return {
        ok: !!r.ok,
        item: r.item || null,
        url: r.url || (r.item && r.item.url) || '',
        platformName: r.platformName || (r.item && r.item.platformName) || '',
        error: r.error || '',
        selected: !!r.ok,
        chosenQuality: '',
        entriesSelected: new Set(entries.map((e) => e.index))
      };
    });
    renderResults();
    Kit.toast(`解析完成：成功 ${res.succeeded} / ${res.total} 条`, res.succeeded > 0 ? 'ok' : 'warn');
  }));

  async function enqueueItems(items, button) {
    if (!items.length) {
      Kit.toast('请先勾选至少一条视频或播放列表条目', 'warn');
      return;
    }
    await Kit.busy(button, async () => {
      const r = await Kit.invoke('download', {
        quality: $('#opt-quality').value,
        proxy: $('#quick-proxy').value.trim(),
        playlistRange: $('#opt-range').value.trim(),
        downloadSubs: $('#opt-subs').checked,
        embedThumbnail: $('#opt-thumb').checked,
        items
      });
      Kit.toast(`已加入 ${r.queued} 个下载任务`, 'ok');
      showView('jobs');
    });
  }

  btnDownloadSelected.addEventListener('click', () => {
    enqueueItems(buildDownloadItemsFromEntries(state.parsed), btnDownloadSelected);
  });

  $('#btn-download-all').addEventListener('click', () => {
    enqueueItems(buildDownloadItemsFromEntries(state.parsed), $('#btn-download-all'));
  });

  // ---------------- 队列 / 历史 / 设置 / 组件挂载 ----------------

  const jobsBadge = $('#jobs-badge');
  const jobsHandle = await Kit.mountJobs($('#jobs-container'), {
    emptyTitle: '队列里还没有任务',
    emptyText: '在「批量解析」粘贴链接并加入下载队列，实时速度和限流重试状态会显示在这里。',
    onChange: ({ active }) => {
      jobsBadge.textContent = String(active);
      jobsBadge.classList.toggle('kit-hidden', active <= 0);
    }
  });

  $('#btn-clear-jobs').addEventListener('click', () => jobsHandle.clearFinished().catch(Kit.handleError));

  await Kit.mountHistory($('#history-container'));
  await Kit.mountAccountPicker($('#account-picker'));
  await Kit.bindSettings(document, (settings) => {
    state.settings = settings;
  });

  Kit.on('accounts', (accState) => renderQuickAccount(accState));
  await Kit.invoke('kit:accounts.state').then(renderQuickAccount).catch(() => {});

  await Kit.mountTools($('#tools-container'));
  async function updateFooterTools() {
    try {
      const list = await Kit.invoke('kit:tools.status');
      const summary = (list || []).map((t) => `${t.name}: ${t.ready ? '已就绪' : '未安装'}`).join(' · ');
      $('#footer-tools-summary').textContent = summary;
    } catch (e) { /* ignore */ }
  }
  Kit.on('tools', () => updateFooterTools());
  await updateFooterTools();
  await renderPlatforms();

  window.__appReady = true;
})();
