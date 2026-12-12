/**
 * DouyinVideoSaver - 页面注入脚本（MAIN world）
 * 运行在页面主世界，捕获当前页面正在播放的视频地址。
 * 通过 window.postMessage 把结果转发给 isolated world 的 content.js。
 *
 * v1.2.x 思路：hook fetch/XHR，猜接口返回结构 → 失败（123 次响应 / 0 个视频对象）
 * v1.3.0 思路（方案 B）：改从"浏览器实际加载了什么"入手：
 *   1. <video> 元素的 src / currentSrc
 *   2. performance.getEntriesByType('resource') 里的媒体资源
 *   3. API hook 降级为辅助，并修复 url_list 数组内字符串从未被采集的 bug
 * v1.5.0 思路（可见视频锚点）：弹层内滑动时 URL 不变、playing 事件慢一拍。
 *   改以"视口内面积最大、正在播放的 <video>"为唯一锚点，元数据从其祖先容器抓，
 *   流地址取切换后新请求且未被上一个视频用过的——彻底消除"稳定慢一个视频"。
 * v1.6.3 修复：同一锚点锁定流地址与元数据，轮询只读取快照；切换时取最早未用流，
 *   避免抖音预加载下一个视频导致"文件名对、视频内容错"。
 *
 * 合规边界：只读取当前页面已经加载/正在播放的视频流，不主动请求额外接口，
 * 不破解签名，不批量抓取，不去水印。
 */
(function () {
  'use strict';

  // 只在抖音/微博域名下运行
  var host = location.hostname;
  var isDouyin = host.indexOf('douyin.com') !== -1;
  var isWeibo = host.indexOf('weibo.com') !== -1 || host.indexOf('weibo.cn') !== -1;
  if (!isDouyin && !isWeibo) return;

  var MSG_FROM_PAGE = '__VIDEOCOLLECTOR_FROM_PAGE__';
  var MSG_TO_PAGE = '__VIDEOCOLLECTOR_TO_PAGE__';

  var META_BLACKLIST = /^(js_error|error|undefined|null|nan|default|unknown|true|false|none|n\/a|-)$/i;

  var VIDEO_FIELD_RE = /^(play_addr|download_addr|mp4_url|m3u8_url|play_url|video_url|stream_url|url_list|bit_rate|addr|src)$/i;

  // v1.5.0: 恢复字节系 CDN 域名与 /obj/ 路径——抖音视频分片本身就走这些。
  // v1.4.0 为解决"抓到 ModalVideo*.js"把整个域名砍掉，属于过度收紧。
  // 正解是靠 NON_VIDEO_EXT_RE 精确排除 .js/.png/.apk，而不是砍域名。
  var VIDEO_CDN_RE = /(douyinvod|snssdk|ixigua|douyincdn|amemv|weibocdn|sinaimg|sinacdn|bytegoofy|bytednsdoc|douyinstatic|weibo\.com\/tv)/i;
  var VIDEO_PATH_RE = /\/(video|aweme|play|media|stream|obj)\//i;
  var VIDEO_EXT_RE = /\.(mp4|m3u8|ts)(?:[?#]|$)/i;
  // 明确的非视频扩展名（一旦命中直接排除）
  var NON_VIDEO_EXT_RE = /\.(js|mjs|css|json|html|htm|png|jpe?g|gif|webp|svg|apk|exe|dmg|zip|woff2?|ttf|ico)(?:[?#]|$)/i;

  var state = {
    videoUrl: null,
    videoUrls: [],
    format: null,
    title: document.title || '',
    author: '',
    cover: '',
    pageUrl: location.href,
    platform: isDouyin ? 'douyin' : 'weibo',
    source: '',
    sourcePriority: 0,  // 3=video元素 2=performance 1=api
    videoId: '',
    matchedId: '',
    apiHits: 0,
    candidateCount: 0,
    perfVideoCount: 0,
    activeVideoCount: 0,   // v1.5.0: 当前可见的 video 元素数
    activeVideoIndex: -1,  // v1.5.0: 被选为"当前视频"的 video 元素序号
    switchSignals: 0,      // v1.5.0: 检测到的视频切换信号次数
    lockedAt: 0,           // v1.6.3: 当前流地址锁定时间
    lockSwitchTime: 0,     // v1.6.3: 锁定对应的切换锚点
    pendingSwitch: false,  // v1.6.3: 已收到播放事件，等待重新锁定
    updatedAt: 0
  };

  // 视频流请求日志：hook fetch/XHR 记录每个流请求的时间，供锚点按时间窗口挑选
  var streamLog = [];        // { url, time }

  // ---------- 诊断采样 ----------
  var diag = {
    idFields: {},
    urlSamples: [],
    keySamples: {},
    urlFieldSamples: [],
    playAddrSamples: [],   // play_addr 对象结构
    perfVideoSamples: [],  // performance 里的视频资源
    videoElements: []      // video 元素状态
  };

  var ID_FIELD_HINT = /(^id$|_id$|Id$|idstr|aweme|item|vid|fid|mid|aweme_id)/i;

  function recordDiag(obj, depth) {
    if (depth > 6 || !obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length && i < 10; i++) recordDiag(obj[i], depth + 1);
      return;
    }
    for (var key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      diag.keySamples[key] = (diag.keySamples[key] || 0) + 1;
      if (ID_FIELD_HINT.test(key)) {
        diag.idFields[key] = (diag.idFields[key] || 0) + 1;
      }
      var val = obj[key];
      if (typeof val === 'string') {
        if (val.indexOf('http') !== -1 && diag.urlSamples.length < 30) {
          var sample = val.slice(0, 180);
          if (diag.urlSamples.indexOf(sample) === -1) diag.urlSamples.push(sample);
        }
        if (/(url|addr|src|play|video|stream|media)/i.test(key) && diag.urlFieldSamples.length < 40) {
          diag.urlFieldSamples.push({ field: key, value: val.slice(0, 140) });
        }
      } else if (val && typeof val === 'object') {
        // 重点：采集 play_addr / download_addr 的完整结构
        if (/(play_addr|download_addr|url_list|bit_rate)/i.test(key) && diag.playAddrSamples.length < 8) {
          try { diag.playAddrSamples.push(key + ': ' + JSON.stringify(val).slice(0, 600)); }
          catch (e) { diag.playAddrSamples.push(key + ': [序列化失败]'); }
        }
        recordDiag(val, depth + 1);
      }
    }
  }

  function getDiagReport() {
    var keys = Object.keys(diag.keySamples).sort(function (a, b) {
      return diag.keySamples[b] - diag.keySamples[a];
    }).slice(0, 40);
    return {
      platform: state.platform,
      pageUrl: location.href.slice(0, 200),
      targetId: state.videoId,
      apiHits: state.apiHits,
      candidateCount: state.candidateCount,
      perfVideoCount: state.perfVideoCount,
      activeVideoCount: state.activeVideoCount,
      activeVideoIndex: state.activeVideoIndex,
      switchSignals: state.switchSignals,
      lockedAt: state.lockedAt,
      lockSwitchTime: state.lockSwitchTime,
      pendingSwitch: state.pendingSwitch,
      idFields: diag.idFields,
      topKeys: keys.map(function (k) { return k + '(' + diag.keySamples[k] + ')'; }),
      urlSamples: diag.urlSamples,
      urlFieldSamples: diag.urlFieldSamples,
      playAddrSamples: diag.playAddrSamples,
      perfVideoSamples: diag.perfVideoSamples,
      videoElements: diag.videoElements,
      streamLogSamples: streamLog.slice(-12).map(function (x) {
        return new Date(x.time).toLocaleTimeString() + ' | ' + x.url.slice(0, 170);
      }),
      usedSource: state.source || '无'
    };
  }

  function sendToContent(payload) {
    window.postMessage(Object.assign({ channel: MSG_FROM_PAGE }, payload), '*');
  }

  // ---------- 工具函数 ----------

  function isVideoField(key) {
    return VIDEO_FIELD_RE.test(key);
  }

  function extractVideoIdFromUrl(url) {
    if (!url) return '';
    var patterns = [
      /[?&]modal_id=(\d+)/i,
      /[?&]aweme_id=(\d+)/i,
      /douyin\.com\/video\/(\d+)/i,
      /[?&]vid=(\d+)/i,
      /weibo\.com\/\d+\/(\w+)/i,
      /[?&]fid=([a-z0-9]+)/i
    ];
    for (var i = 0; i < patterns.length; i++) {
      var m = url.match(patterns[i]);
      if (m && m[1]) return m[1];
    }
    return '';
  }

  /**
   * 判断是否是视频播放地址
   * v1.3.0: 不再死磕 .mp4 扩展名；CDN + 视频路径特征即可放行
   */
  function isVideoUrl(str, fromVideoField) {
    if (typeof str !== 'string') return false;
    var s = str.replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!/^https?:\/\//i.test(s.trim())) return false;
    // v1.4.0: 明确的非视频扩展名优先排除（避免 ModalVideo*.js 之类误判）
    if (NON_VIDEO_EXT_RE.test(s)) return false;
    if (VIDEO_EXT_RE.test(s)) return true;
    if (VIDEO_CDN_RE.test(s) && VIDEO_PATH_RE.test(s)) return true;
    if (fromVideoField && VIDEO_CDN_RE.test(s)) return true;
    return false;
  }

  function normalizeUrl(raw, fromVideoField) {
    if (typeof raw !== 'string') return null;
    var s = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
    if (s.indexOf('//') === 0) s = 'https:' + s;
    if (!/^https?:\/\//i.test(s)) return null;
    // 若字符串里嵌了完整的视频 URL，截取出来
    var m = s.match(/https?:\/\/[^\s"'<>]+?\.(?:mp4|m3u8|ts)(?:[?#][^\s"'<>]*)?/i);
    if (m) return m[0];
    if (isVideoUrl(s, fromVideoField)) return s;
    return null;
  }

  function detectFormat(url) {
    return /\.m3u8(?:[?#]|$)/i.test(url) ? 'm3u8' : 'mp4';
  }

  /**
   * 从候选里挑最适合下载的播放地址。
   * 优先级：m3u8 播放列表 > mp4 直链 > 其他 CDN 地址 > ts 分片
   */
  function pickBestUrl(urls) {
    if (!urls || !urls.length) return null;
    var m3u8 = [], mp4 = [], cdn = [], ts = [];
    for (var i = 0; i < urls.length; i++) {
      var u = urls[i];
      if (/\.m3u8(?:[?#]|$)/i.test(u)) m3u8.push(u);
      else if (/\.ts(?:[?#]|$)/i.test(u)) ts.push(u);
      else if (/\.mp4(?:[?#]|$)/i.test(u)) mp4.push(u);
      else cdn.push(u);
    }
    if (m3u8.length) return m3u8[0];
    if (mp4.length) return mp4[0];
    if (cdn.length) return cdn[0];
    return ts[0] || urls[0];
  }

  function isValidMeta(str, minLen, maxLen) {
    if (typeof str !== 'string') return false;
    var s = str.trim();
    if (s.length < minLen || s.length > maxLen) return false;
    if (META_BLACKLIST.test(s)) return false;
    if (/^[\d_\-+.]+$/.test(s)) return false;
    if (/error|exception|undefined/i.test(s) && s.length < 30) return false;
    return true;
  }

  // ---------- 方案 B 核心 1：performance 资源扫描 ----------

  /**
   * 从浏览器已加载资源里找视频地址。
   * 这是浏览器自己记录的，不依赖任何接口结构，也不发额外请求。
   */
  function collectPerfVideoUrls() {
    var found = [];
    var entries;
    try {
      entries = performance.getEntriesByType('resource') || [];
    } catch (e) { return found; }

    // 最新的排在后面，倒序扫描，优先命中"当前正在播"的
    for (var i = entries.length - 1; i >= 0; i--) {
      var e = entries[i];
      var url = e.name;
      if (!url || !/^https?:\/\//i.test(url)) continue;
      if (url.indexOf('blob:') === 0) continue;

      var hit = false;
      // 信号 1：扩展名明确
      if (VIDEO_EXT_RE.test(url)) hit = true;
      // 信号 2：由 <video>/<audio> 元素发起的请求
      if (!hit && e.initiatorType === 'media') hit = true;
      // 信号 3：已知视频 CDN + 视频路径
      if (!hit && VIDEO_CDN_RE.test(url) && VIDEO_PATH_RE.test(url)) hit = true;

      if (!hit) continue;
      if (found.indexOf(url) === -1) found.push(url);

      if (diag.perfVideoSamples.length < 12) {
        diag.perfVideoSamples.push(
          (e.initiatorType || '?') + ' | ' + url.slice(0, 180)
        );
      }
    }
    return found;
  }

  // ---------- 方案 B 核心 2：video 元素扫描 ----------

  function probeVideoElements() {
    var videos = document.querySelectorAll('video');
    var found = [];
    for (var i = 0; i < videos.length; i++) {
      var v = videos[i];
      var src = '';
      try { src = v.currentSrc || v.src || ''; } catch (e) {}

      if (diag.videoElements.length < 8) {
        diag.videoElements.push({
          src: String(src).slice(0, 160),
          readyState: v.readyState,
          paused: v.paused,
          poster: v.poster ? String(v.poster).slice(0, 120) : ''
        });
      }

      if (!src || src.indexOf('blob:') === 0) continue;  // blob = MSE，靠 performance 抓分片
      var normalized = normalizeUrl(src, true);
      if (normalized && found.indexOf(normalized) === -1) found.push(normalized);
      if (!state.cover && v.poster && /^https?:/i.test(v.poster)) state.cover = v.poster;
    }
    return found;
  }

  // ---------- v1.5.0 核心：可见视频锚点 ----------
  // 核心原则：用户正在看的那个视频 = 视口内面积最大、且正在播放的 <video>。
  // 这是物理事实，不依赖 URL（弹层内滑动不变）、不依赖事件时序，因此不会"慢一拍"。

  var activeVideoEl = null;      // 当前锚定的 video 元素
  var lastSwitchTime = 0;        // 最近一次视频切换的时刻
  var lastSwitchSignalAt = 0;    // v1.6.3: 切换事件去抖
  var usedStreamUrls = {};       // 已锁定给某个视频的流，新视频不再复用
  var lockedStreamUrl = null;    // v1.6.3: 当前锚点已锁定的流地址

  function findActiveVideo() {
    var videos = document.querySelectorAll('video');
    var vw = window.innerWidth || document.documentElement.clientWidth || 1080;
    var vh = window.innerHeight || document.documentElement.clientHeight || 1920;
    var best = null, bestScore = 0, visibleCount = 0;
    for (var i = 0; i < videos.length; i++) {
      var v = videos[i];
      var area = 0;
      try {
        var r = v.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
          var w = Math.min(r.right, vw) - Math.max(r.left, 0);
          var h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
          if (w > 0 && h > 0) area = w * h;
        }
      } catch (e) {}
      if (area > 0) visibleCount++;
      var playing = (!v.paused && v.readyState >= 2) ? 1 : 0;
      // 播放中的视频巨大加权；面积用于同级比较
      var score = area * (playing ? 2 : 1) + (playing ? vw * vh : 0);
      if (score > bestScore) { bestScore = score; best = v; state.activeVideoIndex = i; }
    }
    state.activeVideoCount = visibleCount;
    return best;
  }

  /** v1.6.3: 为当前 video 挑流。MSE 时取“切换后最早”的未用流，避免抓到预加载的下一个视频。 */
  function assignStreamToVideo(videoEl) {
    if (!videoEl) return [];
    var src = '';
    try { src = videoEl.currentSrc || videoEl.src || ''; } catch (e) {}
    if (src && src.indexOf('blob:') !== 0) {
      var n = normalizeUrl(src, true);
      if (n) return [n];
    }
    var out = [];
    // 切换锚点由 onPlayEvent 记录，向前回看 1 秒覆盖本次切换触发的流请求。
    var floor = lastSwitchTime > 0 ? lastSwitchTime - 1000 : 0;
    for (var i = 0; i < streamLog.length && out.length < 5; i++) {
      var item = streamLog[i];
      if (item.time < floor) continue;
      if (usedStreamUrls[item.url]) continue;
      out.push(item.url);
    }
    // 首屏或事件时序异常时，退回锚点之后最近的一小段，仍然只取未用流。
    if (!out.length && lastSwitchTime > 0) {
      for (var j = streamLog.length - 1; j >= 0 && out.length < 5; j--) {
        if (streamLog[j].time < lastSwitchTime - 8000) break;
        if (!usedStreamUrls[streamLog[j].url]) out.push(streamLog[j].url);
      }
    }
    return out;
  }

  function resetForVideoSwitch() {
    state.switchSignals++;
    lastSwitchTime = Date.now();
    // v1.6.3: 切换视频必须解除流锁定，否则会继续下载上一个视频
    lockedStreamUrl = null;
    state.lockedAt = 0;
    state.lockSwitchTime = 0;
    state.pendingSwitch = false;
    state.videoUrl = null;
    state.videoUrls = [];
    state.sourcePriority = 0;
    state.source = '';
    state.title = '';
    state.author = '';
    state.cover = '';
    diag.videoElements = [];
    diag.perfVideoSamples = [];
  }

  // ---------- 视频流请求记录（供 playing 锁定使用） ----------

  function logStreamUrl(url) {
    if (!isVideoUrl(url, false)) return;
    streamLog.push({ url: url, time: Date.now() });
    if (streamLog.length > 120) {
      var dropped = streamLog.shift();
      // v1.5.0: 滑出窗口的流解除"已用"标记，避免长时间刷视频后所有流都被耗尽
      if (dropped && dropped.url) delete usedStreamUrls[dropped.url];
    }
  }

  /**
   * v1.5.0: playing 事件不再直接锁定视频流（会慢一拍）。
   * 它只作为"发生了切换"的提醒，真正的锚定在 probeBrowserVideo 里由可见 video 决定。
   */
  function lockCurrentPlayback() {
    state.switchSignals++;
    probeBrowserVideo();
    return true;
  }

  /** v1.6.3: 只在真正锁定时消耗选中的流，避免轮询把当前流提前标记成“已用”。 */
  function lockAndUpdate(best, urls, source, priority) {
    if (!best) return false;
    usedStreamUrls[best] = true;
    lockedStreamUrl = best;
    state.lockedAt = Date.now();
    state.lockSwitchTime = lastSwitchTime;
    state.pendingSwitch = false;
    state.perfVideoCount = urls.length;
    updateVideo(best, urls, null, source, priority);
    return true;
  }

  // ---------- v1.5.0 核心 3：以可见 video 为锚的综合探测 ----------

  function probeBrowserVideo() {
    var active = findActiveVideo();

    if (!active) {
      state.activeVideoIndex = -1;
      return;
    }

    // 可见 video 元素变了 = 用户滑到了新视频 → 重置，避免沿用上一个视频的数据
    if (active !== activeVideoEl) {
      activeVideoEl = active;
      resetForVideoSwitch();
    }

    // v1.6.3: 同一锚点已锁定流时，轮询只刷新元数据，绝不再换流。
    // 这是“文件名对、视频内容错”的根因修复：预加载的下一个视频不能再覆盖当前流。
    if (lockedStreamUrl && !state.pendingSwitch) {
      // v1.6.3: 元数据也跟着锁走。轮询期间连标题都不刷新，
      // 保证文件名与视频内容永远来自同一次快照。
      return;
    }

    if (!state.cover && active.poster && /^https?:/i.test(active.poster)) state.cover = active.poster;

    var urls = assignStreamToVideo(active);
    if (urls.length && lockAndUpdate(pickBestUrl(urls), urls, '可见视频', 5)) return;

    // 兜底 1：非 blob 的 video 元素直链
    var elUrls = probeVideoElements();
    var freshEl = [];
    for (var e = 0; e < elUrls.length; e++) {
      if (!usedStreamUrls[elUrls[e]]) freshEl.push(elUrls[e]);
    }
    if (freshEl.length && lockAndUpdate(pickBestUrl(freshEl), freshEl, 'video元素', 3)) return;

    // 兜底 2：performance 里未用过的资源
    var perfUrls = collectPerfVideoUrls();
    var fresh = [];
    for (var p = 0; p < perfUrls.length; p++) {
      if (!usedStreamUrls[perfUrls[p]]) fresh.push(perfUrls[p]);
    }
    if (fresh.length) lockAndUpdate(pickBestUrl(fresh), fresh, '浏览器资源', 2);
  }

  // ---------- API hook 降级为辅助 + bug 修复 ----------

  var candidateVideoObjects = [];

  /**
   * v1.3.0 关键 bug 修复：
   * 旧版遇到 url_list 数组时，把每个元素当独立节点递归；
   * 但元素是字符串 → 立即 return，导致数组里的 URL 从未被采集。
   * 新版把父字段名一路传下去，数组元素按字符串处理。
   */
  function collectUrlsDeep(node, urls, depth, parentKey) {
    if (depth > 10 || node === null || node === undefined) return;

    if (typeof node === 'string') {
      var fromField = !!(parentKey && (isVideoField(parentKey) || /url_list|urls|addr|src/i.test(parentKey)));
      if (isVideoUrl(node, fromField)) {
        var u = normalizeUrl(node, fromField);
        if (u && urls.indexOf(u) === -1) urls.push(u);
      }
      return;
    }
    if (typeof node !== 'object') return;

    if (Array.isArray(node)) {
      for (var i = 0; i < node.length && i < 40; i++) {
        collectUrlsDeep(node[i], urls, depth + 1, parentKey);
      }
      return;
    }

    for (var key in node) {
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      collectUrlsDeep(node[key], urls, depth + 1, key);
    }
  }

  function scanVideoObjects(obj, depth) {
    if (depth > 12 || !obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length && i < 40; i++) scanVideoObjects(obj[i], depth + 1);
      return;
    }

    var objId = '';
    var idKeys = ['aweme_id', 'awemeId', 'idstr', 'video_id', 'item_id'];
    for (var k = 0; k < idKeys.length; k++) {
      var v = obj[idKeys[k]];
      if (v !== undefined && v !== null && /^[a-z0-9_]+$/i.test(String(v))) {
        objId = String(v);
        break;
      }
    }

    if (objId) {
      var urls = [];
      collectUrlsDeep(obj, urls, 0, '');
      if (urls.length) candidateVideoObjects.push({ id: objId, urls: urls });
    }

    for (var k2 in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k2)) {
        var val2 = obj[k2];
        if (val2 && typeof val2 === 'object') scanVideoObjects(val2, depth + 1);
      }
    }
  }

  function extractFromText(text, sourceUrl) {
    if (!text || typeof text !== 'string') return;
    if (text.length > 5 * 1024 * 1024) return;
    var trimmed = text.trim();
    if (trimmed.charAt(0) !== '{' && trimmed.charAt(0) !== '[') return;
    var json;
    try { json = JSON.parse(trimmed); } catch (e) { return; }

    state.apiHits++;
    recordDiag(json, 0);
    candidateVideoObjects = [];
    scanVideoObjects(json, 0);
    state.candidateCount = candidateVideoObjects.length;
    if (!candidateVideoObjects.length) return;

    var targetId = state.videoId || extractVideoIdFromUrl(location.href);
    var matched = null;
    if (targetId) {
      for (var i = 0; i < candidateVideoObjects.length; i++) {
        if (candidateVideoObjects[i].id === targetId) { matched = candidateVideoObjects[i]; break; }
      }
    }
    if (!matched) {
      for (var j = 0; j < candidateVideoObjects.length; j++) {
        if (candidateVideoObjects[j].id) { matched = candidateVideoObjects[j]; break; }
      }
    }
    if (!matched) matched = candidateVideoObjects[0];

    var urls = matched.urls.slice();
    state.matchedId = matched.id || '';
    updateVideo(pickBestUrl(urls), urls, null, '接口辅助', 1);
  }

  // ---------- 元数据 ----------

  function extractMetaFromNode(node) {
    if (!node || typeof node !== 'object') return;
    var authorKeys = ['nickname', 'screen_name', 'author_name', 'user_name', 'name'];
    var titleKeys = ['desc', 'title', 'caption'];

    if (!state.author && node.author && typeof node.author === 'object') {
      var a = node.author.nickname || node.author.screen_name || node.author.author_name || node.author.name;
      if (isValidMeta(a, 1, 80)) state.author = a.trim();
    }
    if (!state.author) {
      for (var j = 0; j < authorKeys.length; j++) {
        if (isValidMeta(node[authorKeys[j]], 1, 80)) { state.author = node[authorKeys[j]].trim(); break; }
      }
    }
    if (!state.title || state.title === document.title) {
      for (var t = 0; t < titleKeys.length; t++) {
        if (isValidMeta(node[titleKeys[t]], 3, 300)) { state.title = node[titleKeys[t]].trim(); break; }
      }
    }
    applyDOMMeta();
  }

  function applyDOMMeta() {
    var rules = {
      douyin: {
        author: ['[data-e2e="video-author-nickname"]', '.author-info__name', '.account-name', '[class*="author"] [class*="name"]'],
        title: ['[data-e2e="video-desc"]', '.video-info-detail .desc', '.desc-info', '[class*="video"] [class*="desc"]']
      },
      weibo: {
        author: ['.name', '.username', '[class*="nickname"]'],
        title: ['.text', '[class*="detail"] [class*="text"]']
      }
    };
    var r = rules[state.platform] || rules.douyin;

    function textOf(el, minLen, maxLen) {
      if (!el) return null;
      var txt = (el.innerText || el.textContent || '').trim();
      return isValidMeta(txt, minLen, maxLen) ? txt : null;
    }

    // v1.5.0: 优先从 activeVideo 的祖先容器抓——弹层里上一个视频的卡片
    // 往往排在 DOM 前面，全局 querySelector 会抓错（这正是"慢一拍"的一半原因）。
    var author = null, title = null;
    if (activeVideoEl) {
      var scope = activeVideoEl;
      for (var level = 0; level < 6 && scope; level++) {
        for (var ai = 0; ai < r.author.length && !author; ai++) {
          author = textOf(scope.querySelector(r.author[ai]), 1, 80);
        }
        for (var ti = 0; ti < r.title.length && !title; ti++) {
          title = textOf(scope.querySelector(r.title[ti]), 3, 300);
        }
        if (author && title) break;
        scope = scope.parentElement;
      }
    }

    // 全局兜底（仅当容器内没抓到）
    if (!author) {
      for (var a2 = 0; a2 < r.author.length && !author; a2++) {
        author = textOf(document.querySelector(r.author[a2]), 1, 80);
      }
    }
    if (!title) {
      for (var t2 = 0; t2 < r.title.length && !title; t2++) {
        title = textOf(document.querySelector(r.title[t2]), 3, 300);
      }
    }

    if (author) state.author = author;
    if (title) state.title = title;

    if (!state.title || state.title === document.title) {
      var og = document.querySelector('meta[property="og:title"]');
      if (og && isValidMeta(og.content, 3, 300)) state.title = og.content.trim();
    }
  }

  function updateVideo(url, allUrls, node, source, priority) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    priority = priority || 0;
    // 不用低优先级来源覆盖高优先级来源的结果
    if (state.videoUrl && priority < state.sourcePriority) return;

    state.videoUrl = url;
    state.source = source || '';
    state.sourcePriority = priority;
    state.format = detectFormat(url);
    if (allUrls && allUrls.length) {
      allUrls.forEach(function (u) {
        if (u && state.videoUrls.indexOf(u) === -1) state.videoUrls.push(u);
      });
    } else if (state.videoUrls.indexOf(url) === -1) {
      state.videoUrls.push(url);
    }
    if (node) extractMetaFromNode(node);
    else applyDOMMeta();
    state.updatedAt = Date.now();
    state.pageUrl = location.href;
    sendToContent({ type: 'VIDEO_FOUND', payload: getState() });
  }

  function getState() {
    return {
      videoUrl: state.videoUrl,
      videoUrls: state.videoUrls.slice(0, 10),
      format: state.format,
      title: state.title,
      author: state.author,
      cover: state.cover,
      pageUrl: state.pageUrl,
      platform: state.platform,
      source: state.source,
      videoId: state.videoId,
      matchedId: state.matchedId,
      apiHits: state.apiHits,
      candidateCount: state.candidateCount,
      perfVideoCount: state.perfVideoCount,
      activeVideoCount: state.activeVideoCount,
      activeVideoIndex: state.activeVideoIndex,
      switchSignals: state.switchSignals,
      lockedAt: state.lockedAt,
      lockSwitchTime: state.lockSwitchTime,
      pendingSwitch: state.pendingSwitch,
      updatedAt: state.updatedAt
    };
  }

  // ---------- SPA 导航 ----------

  function refreshVideoId() {
    var id = extractVideoIdFromUrl(location.href);
    if (id !== state.videoId) {
      state.videoId = id;
      state.matchedId = '';
      state.videoUrl = null;
      state.videoUrls = [];
      state.sourcePriority = 0;
      state.source = '';
      state.title = document.title || '';
      state.author = '';
      state.cover = '';
      diag.perfVideoSamples = [];
      diag.videoElements = [];
      // v1.5.0: URL 变化时重置锚点（弹层内滑动 URL 不变，走不到这里）
      activeVideoEl = null;
      usedStreamUrls = {};
      lastSwitchTime = Date.now();
      lockedStreamUrl = null;
      state.lockedAt = 0;
      state.lockSwitchTime = 0;
      state.pendingSwitch = false;
      lastSwitchSignalAt = 0;
    }
  }

  var origPushState = history.pushState;
  var origReplaceState = history.replaceState;
  history.pushState = function () {
    var r = origPushState.apply(this, arguments);
    setTimeout(refreshVideoId, 0);
    return r;
  };
  history.replaceState = function () {
    var r = origReplaceState.apply(this, arguments);
    setTimeout(refreshVideoId, 0);
    return r;
  };
  window.addEventListener('popstate', function () { setTimeout(refreshVideoId, 0); });

  // ---------- Hook fetch（辅助） ----------
  var originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (input) {
      var sourceUrl = typeof input === 'string' ? input : (input && input.url) || '';
      // v1.4.0: 记录视频流请求（含 MSE 分片），供 playing 锁定使用
      logStreamUrl(sourceUrl);
      var args = arguments;
      return originalFetch.apply(this, args).then(function (response) {
        try {
          var clone = response.clone();
          clone.text().then(function (text) { extractFromText(text, sourceUrl); }).catch(function () {});
        } catch (e) {}
        return response;
      });
    };
  }

  // ---------- Hook XHR（辅助） ----------
  var OriginalXHR = window.XMLHttpRequest;
  if (OriginalXHR) {
    var origOpen = OriginalXHR.prototype.open;
    var origSend = OriginalXHR.prototype.send;
    OriginalXHR.prototype.open = function (method, url) {
      this.__vcUrl = url;
      // v1.4.0: 记录视频流请求，供 playing 锁定使用
      logStreamUrl(url);
      return origOpen.apply(this, arguments);
    };
    OriginalXHR.prototype.send = function () {
      var self = this;
      this.addEventListener('load', function () {
        try {
          if (self.responseType === '' || self.responseType === 'text') {
            extractFromText(self.responseText, self.__vcUrl || '');
          }
        } catch (e) {}
      });
      return origSend.apply(this, arguments);
    };
  }

  // ---------- 响应 popup 查询 ----------
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.channel !== MSG_TO_PAGE) return;
    if (data.type === 'GET_STATE') {
      refreshVideoId();
      probeBrowserVideo();
      sendToContent({ type: 'STATE_RESPONSE', payload: getState(), requestId: data.requestId });
    } else if (data.type === 'GET_DIAG') {
      refreshVideoId();
      probeBrowserVideo();
      sendToContent({ type: 'DIAG_RESPONSE', report: getDiagReport(), requestId: data.requestId });
    }
  });

  // ---------- v1.5.0: 视频切换信号 ----------
  // 这些事件不冒泡，必须在捕获阶段监听 document。
  // 复用同一个 <video> 元素换视频时，playing/play 不一定触发，但
  // emptied/loadstart/seeked/durationchange 一定会有一个 fired。
  function onPlayEvent(e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    var now = Date.now();
    // 一次切换会连发多个事件（loadstart/playing/durationchange...），去抖避免反复换流
    if (now - lastSwitchSignalAt < 500) return;
    lastSwitchSignalAt = now;
    // 让新流的请求先进 streamLog，再做锚定。
    // 锚点向前回看 500ms，覆盖事件触发前后的流请求。
    setTimeout(function () {
      state.switchSignals++;
      lastSwitchTime = now - 500;
      lockedStreamUrl = null;
      state.lockedAt = 0;
      state.lockSwitchTime = 0;
      state.pendingSwitch = true;
      probeBrowserVideo();
    }, 180);
  }
  ['playing', 'play', 'emptied', 'loadstart', 'seeked', 'durationchange'].forEach(function (evt) {
    document.addEventListener(evt, onPlayEvent, true);
  });

  // ---------- 初始化 ----------
  refreshVideoId();
  // 动态插入的 <video> 元素也要抓到
  try {
    var mo = new MutationObserver(function () { probeBrowserVideo(); });
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (e) {}
  setInterval(function () { refreshVideoId(); probeBrowserVideo(); }, 1200);
  probeBrowserVideo();
  window.addEventListener('load', function () {
    setTimeout(function () {
      refreshVideoId();
      probeBrowserVideo();
      sendToContent({ type: 'VIDEO_FOUND', payload: getState() });
    }, 800);
  });

  sendToContent({ type: 'INJECTED', payload: { platform: state.platform, videoId: state.videoId } });
})();
