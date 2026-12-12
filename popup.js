/**
 * DouyinVideoSaver - Popup 交互逻辑
 */

'use strict';

// DOM 元素
var videoCard = document.getElementById('videoCard');
var noVideo = document.getElementById('noVideo');
var platformBadge = document.getElementById('platformBadge');
var videoTitle = document.getElementById('videoTitle');
var videoAuthor = document.getElementById('videoAuthor');
var videoFormat = document.getElementById('videoFormat');
var downloadBtn = document.getElementById('downloadBtn');
var copyLinkBtn = document.getElementById('copyLinkBtn');
var downloadStatus = document.getElementById('downloadStatus');
var historyList = document.getElementById('historyList');
var clearHistoryBtn = document.getElementById('clearHistoryBtn');
var readmeLink = document.getElementById('readmeLink');
var debugToggle = document.getElementById('debugToggle');
var debugWrap = document.getElementById('debugWrap');
var debugSource = document.getElementById('debugSource');
var debugUrl = document.getElementById('debugUrl');
var debugCount = document.getElementById('debugCount');
var debugVideoId = document.getElementById('debugVideoId');
var debugMatchedId = document.getElementById('debugMatchedId');
var debugProbe = document.getElementById('debugProbe');
var debugPerf = document.getElementById('debugPerf');
var debugAnchor = document.getElementById('debugAnchor');
var debugLock = document.getElementById('debugLock');
var copyDiagBtn = document.getElementById('copyDiagBtn');
var diagStatus = document.getElementById('diagStatus');

var currentVideo = null;
var isDownloading = false;

// ---------- 初始化 ----------

document.addEventListener('DOMContentLoaded', function () {
  init();
});

async function init() {
  await detectVideo();
  await loadHistory();

  downloadBtn.addEventListener('click', handleDownload);
  copyLinkBtn.addEventListener('click', handleCopyLink);
  copyDiagBtn.addEventListener('click', handleCopyDiag);
  clearHistoryBtn.addEventListener('click', handleClearHistory);
  debugToggle.addEventListener('click', function (e) {
    e.preventDefault();
    debugWrap.classList.toggle('hidden');
  });
  readmeLink.addEventListener('click', function (e) {
    e.preventDefault();
    chrome.runtime.openOptionsPage ? chrome.runtime.openOptionsPage() :
      window.open('https://github.com/', '_blank');
  });

  // 监听后台进度通知
  chrome.runtime.onMessage.addListener(function (msg) {
    if (msg.action === 'downloadProgress' && msg.progress) {
      var p = msg.progress;
      showStatus('正在下载分片 ' + p.current + '/' + p.total + '...', 'progress');
    }
  });
}

// ---------- 检测视频 ----------

async function detectVideo() {
  try {
    // 先向 content script 请求当前状态
    var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) {
      showNoVideo();
      return;
    }

    var response = await new Promise(function (resolve) {
      chrome.tabs.sendMessage(tabs[0].id, { action: 'getCurrentVideo' }, function (res) {
        resolve(res);
      });
    });

    // 无论是否抓到视频地址，只要有状态对象就先填调试区
    if (response && response.video) {
      fillDebug(response.video);
    }

    if (response && response.success && response.video && response.video.videoUrl) {
      currentVideo = response.video;
      showVideo(currentVideo);
    } else {
      // 回退到 background 缓存
      var cached = await getCachedVideo();
      if (cached && cached.videoUrl) {
        currentVideo = cached;
        showVideo(currentVideo);
      } else {
        showNoVideo();
      }
    }
  } catch (err) {
    var cached = await getCachedVideo();
    if (cached && cached.videoUrl) {
      currentVideo = cached;
      showVideo(currentVideo);
    } else {
      showNoVideo();
    }
  }
}

function getCachedVideo() {
  return new Promise(function (resolve) {
    chrome.runtime.sendMessage({ action: 'getCachedVideo' }, function (res) {
      resolve(res && res.success ? res.video : null);
    });
  });
}

/**
 * v1.6.0：地址二次校验——inject 层已过滤，这里再挡一次明显非视频的 URL，
 * 避免"卡片显示了但地址其实是网页/JS，点了存成 .htm"的假成功。
 */
function isValidVideoUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  var nonVideo = /\.(js|mjs|css|json|html|htm|png|jpe?g|gif|webp|svg|apk|exe|dmg|zip|woff2?|ttf|ico)(?:[?#]|$)/i;
  return !nonVideo.test(url);
}

function showVideo(video) {
  // 地址无效则按"未检测到"处理，并禁用按钮
  if (!isValidVideoUrl(video.videoUrl)) {
    showNoVideo();
    return;
  }

  noVideo.classList.add('hidden');
  videoCard.classList.remove('hidden');
  downloadBtn.disabled = false;
  copyLinkBtn.disabled = false;

  platformBadge.textContent = '抖音';
  platformBadge.className = 'platform-badge';

  videoTitle.textContent = video.title || '未命名视频';
  videoAuthor.textContent = video.author ? '作者: ' + video.author : '';
  videoFormat.textContent = '格式: ' + (video.format === 'm3u8' ? 'M3U8 流（将保存为 TS）' : 'MP4') +
    (video.videoUrls && video.videoUrls.length > 1 ? ' · 找到 ' + video.videoUrls.length + ' 个地址' : '');

  fillDebug(video);
}

/**
 * 填充调试信息区（独立于视频卡片，有无视频都调用）
 */
function fillDebug(video) {
  video = video || {};
  debugVideoId.textContent = video.videoId || '无（URL 中未找到）';
  debugMatchedId.textContent = video.matchedId || '未匹配';
  debugSource.textContent = video.source || (video.videoUrl ? '未知' : '未捕获到视频地址');
  debugUrl.textContent = video.videoUrl ? video.videoUrl.slice(0, 150) + (video.videoUrl.length > 150 ? '…' : '') : '-';
  debugUrl.title = video.videoUrl || '';
  debugCount.textContent = (video.videoUrls ? video.videoUrls.length : 0) + ' 个候选地址';
  debugPerf.textContent = (video.perfVideoCount || 0) + ' 个浏览器实测资源' + (video.source ? '（命中：' + video.source + '）' : '');
  debugProbe.textContent = 'JSON 响应 ' + (video.apiHits || 0) + ' 次 / 视频对象 ' + (video.candidateCount || 0) + ' 个';
  debugAnchor.textContent = (video.activeVideoIndex >= 0 ? '第' + (video.activeVideoIndex + 1) + '个' : '无') +
    ' / 可见 ' + (video.activeVideoCount || 0) + ' 个 / 切换 ' + (video.switchSignals || 0) + ' 次';

  // v1.6.3: 锁定时间与切换锚点，用于确认“文件名 + 视频内容”来自同一次快照
  if (video.lockedAt) {
    var fmtTime = function (ts) {
      var d = new Date(ts);
      return String(d.getHours()).padStart(2, '0') + ':' +
        String(d.getMinutes()).padStart(2, '0') + ':' +
        String(d.getSeconds()).padStart(2, '0');
    };
    debugLock.textContent = '流 ' + fmtTime(video.lockedAt) + ' / 锚点 ' +
      (video.lockSwitchTime ? fmtTime(video.lockSwitchTime) : '首屏') +
      (video.pendingSwitch ? ' / 待重锁' : '');
  } else {
    debugLock.textContent = '未锁定';
  }
}

function showNoVideo() {
  videoCard.classList.add('hidden');
  noVideo.classList.remove('hidden');
  // v1.6.0：无有效视频地址时禁用下载/复制，避免"点了却存成 .htm 还记成功"
  downloadBtn.disabled = true;
  copyLinkBtn.disabled = true;
}

// ---------- 下载 ----------

function handleDownload() {
  if (!currentVideo || !currentVideo.videoUrl || isDownloading) return;

  isDownloading = true;
  downloadBtn.disabled = true;
  downloadBtn.querySelector('span:last-child').textContent = '下载中...';
  showStatus('正在准备下载...', 'progress');

  chrome.runtime.sendMessage({
    action: 'startDownload',
    video: currentVideo
  }, function (response) {
    isDownloading = false;
    downloadBtn.disabled = false;
    downloadBtn.querySelector('span:last-child').textContent = '下载到本地';

    if (chrome.runtime.lastError) {
      showStatus('通信失败: ' + chrome.runtime.lastError.message, 'error');
      return;
    }

    if (response && response.success) {
      var r = response.result;
      var msg = '已保存到下载文件夹: ' + r.filename;
      if (r.segments) {
        msg += '（' + r.segments + '/' + r.totalSegments + ' 个分片）';
      }
      showStatus(msg, 'success');
      loadHistory(); // 刷新历史
    } else {
      showStatus('下载失败: ' + (response && response.error ? response.error : '未知错误'), 'error');
    }
  });
}

function showStatus(text, type) {
  downloadStatus.textContent = text;
  downloadStatus.className = 'download-status ' + type;
}

// ---------- 复制链接 ----------

async function handleCopyLink() {
  if (!currentVideo || !currentVideo.videoUrl) {
    showStatus('没有可复制的视频地址', 'error');
    return;
  }
  try {
    await navigator.clipboard.writeText(currentVideo.videoUrl);
    showStatus('视频链接已复制，可粘贴到新标签页手动打开', 'success');
  } catch (err) {
    // 剪贴板 API 可能不可用（如非 HTTPS 上下文），回退到 textarea + execCommand
    try {
      var ta = document.createElement('textarea');
      ta.value = currentVideo.videoUrl;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showStatus('视频链接已复制，可粘贴到新标签页手动打开', 'success');
    } catch (e2) {
      showStatus('复制失败: ' + e2.message, 'error');
    }
  }
}

// ---------- 复制诊断报告 ----------

async function handleCopyDiag() {
  copyDiagBtn.disabled = true;
  copyDiagBtn.textContent = '获取中...';
  diagStatus.classList.add('hidden');

  try {
    // 向 content script 请求诊断报告
    var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) throw new Error('无法获取当前标签页');

    var response = await new Promise(function (resolve) {
      chrome.tabs.sendMessage(tabs[0].id, { action: 'getDiag' }, function (res) { resolve(res); });
    });

    if (!response || !response.success || !response.report) {
      throw new Error((response && response.error) || '未获取到诊断数据');
    }

    var report = response.report;
    var text = '=== DouyinVideoSaver 诊断报告 ===\n' +
      '平台: 抖音\n' +
      '页面: ' + report.pageUrl + '\n' +
      '目标ID: ' + (report.targetId || '无') + '\n' +
      '命中来源: ' + (report.usedSource || '无') + '\n' +
      '锚点: 第 ' + ((report.activeVideoIndex >= 0 ? report.activeVideoIndex + 1 : 0)) + ' 个 video / 可见 ' +
        (report.activeVideoCount || 0) + ' 个 / 切换信号 ' + (report.switchSignals || 0) + ' 次\n' +
      'JSON响应: ' + report.apiHits + ' 次 / 视频对象: ' + report.candidateCount + ' 个 / 浏览器实测资源: ' + (report.perfVideoCount || 0) + ' 个\n\n' +
      '【video元素状态】\n' + (report.videoElements || []).map(function (x) {
        return 'src=' + x.src + ' | readyState=' + x.readyState + ' | paused=' + x.paused;
      }).join('\n') + '\n\n' +
      '【流请求时间线(最近12)】\n' + (report.streamLogSamples || []).join('\n') + '\n\n' +
      '【浏览器实测视频资源】\n' + (report.perfVideoSamples || []).join('\n') + '\n\n' +
      '【play_addr结构采样】\n' + (report.playAddrSamples || []).join('\n') + '\n\n' +
      '【ID字段名】\n' + JSON.stringify(report.idFields, null, 2) + '\n\n' +
      '【常见字段名 Top40】\n' + (report.topKeys || []).join(', ') + '\n\n' +
      '【URL样本(前30)】\n' + (report.urlSamples || []).join('\n') + '\n\n' +
      '【视频相关字段】\n' + (report.urlFieldSamples || []).map(function (x) {
        return x.field + ': ' + x.value;
      }).join('\n');

    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }

    diagStatus.textContent = '诊断报告已复制（含 ' + report.apiHits + ' 次响应采样），可发给开发者排查';
    diagStatus.className = 'diag-status success';
    diagStatus.classList.remove('hidden');
  } catch (err) {
    diagStatus.textContent = '获取失败: ' + (err && err.message ? err.message : err);
    diagStatus.className = 'diag-status error';
    diagStatus.classList.remove('hidden');
  } finally {
    copyDiagBtn.disabled = false;
    copyDiagBtn.textContent = '复制诊断报告';
  }
}

// ---------- 历史记录 ----------

async function loadHistory() {
  var response = await new Promise(function (resolve) {
    chrome.runtime.sendMessage({ action: 'getHistory' }, function (res) { resolve(res); });
  });

  if (!response || !response.success || !response.history || !response.history.length) {
    historyList.innerHTML = '<div class="empty-history">暂无下载记录</div>';
    return;
  }

  var html = '';
  response.history.forEach(function (item) {
    var date = new Date(item.downloadedAt);
    var timeStr = (date.getMonth() + 1) + '/' + date.getDate() + ' ' +
      String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
    var statusClass = item.status === 'success' ? 'success' : 'failed';
    var statusText = item.status === 'success' ? '成功' : '失败';
    var errorText = item.status === 'failed' && item.error
      ? ' · ' + escapeHtml(item.error) : '';

    html += '<div class="history-item">' +
      '<span class="history-platform">抖音</span>' +
      '<div class="history-info">' +
        '<div class="history-title">' + escapeHtml(item.title || '未命名') + '</div>' +
        '<div class="history-meta">' + timeStr + (item.author ? ' · ' + escapeHtml(item.author) : '') + errorText + '</div>' +
      '</div>' +
      '<span class="history-status ' + statusClass + '">' + statusText + '</span>' +
    '</div>';
  });
  historyList.innerHTML = html;
}

function handleClearHistory() {
  if (!confirm('确定清空所有下载记录吗？（不会删除已下载的文件）')) return;
  chrome.runtime.sendMessage({ action: 'clearHistory' }, function () {
    loadHistory();
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
