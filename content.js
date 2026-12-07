/**
 * DouyinVideoSaver - 内容脚本（isolated world）
 * 作为页面注入脚本（inject.js）与扩展后台之间的桥梁。
 */
(function () {
  'use strict';

  var MSG_FROM_PAGE = '__VIDEOCOLLECTOR_FROM_PAGE__';
  var MSG_TO_PAGE = '__VIDEOCOLLECTOR_TO_PAGE__';

  // 缓存当前页面检测到的视频信息
  var currentVideo = null;

  // 监听来自页面主世界的消息
  // 注意：isolated world 与 MAIN world 之间 postMessage 的 source 判定不稳定，
  // 因此只用私有 channel 字符串做来源校验
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.channel !== MSG_FROM_PAGE) return;

    if (data.type === 'VIDEO_FOUND' || data.type === 'STATE_RESPONSE') {
      currentVideo = data.payload;
      chrome.runtime.sendMessage({
        action: 'videoDetected',
        payload: data.payload
      }).catch(function () {});
    } else if (data.type === 'DIAG_RESPONSE') {
      // 诊断报告通过 runtime 消息转发给 popup
      chrome.runtime.sendMessage({
        action: 'diagData',
        report: data.report
      }).catch(function () {});
    } else if (data.type === 'INJECTED') {
      console.log('[DouyinVideoSaver] 注入成功:', data.payload.platform);
    }
  });

  // 向页面主世界请求当前状态
  function requestPageState() {
    return new Promise(function (resolve) {
      var requestId = Date.now() + '-' + Math.random().toString(36).slice(2);
      var timeout = setTimeout(function () {
        window.removeEventListener('message', handler);
        resolve(currentVideo);
      }, 1000);

      function handler(event) {
        var data = event.data;
        if (!data || data.channel !== MSG_FROM_PAGE) return;
        if (data.type === 'STATE_RESPONSE' && data.requestId === requestId) {
          clearTimeout(timeout);
          window.removeEventListener('message', handler);
          currentVideo = data.payload;
          resolve(data.payload);
        }
      }
      window.addEventListener('message', handler);
      // 必须用 postMessage 跨 isolated world / MAIN world；CustomEvent 不跨 world
      window.postMessage({
        channel: MSG_TO_PAGE,
        type: 'GET_STATE',
        requestId: requestId
      }, '*');
    });
  }

  // 缓存最新的诊断报告
  var latestDiag = null;

  // 向页面主世界请求诊断报告
  function requestDiag() {
    return new Promise(function (resolve) {
      var requestId = 'diag-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      var timeout = setTimeout(function () {
        window.removeEventListener('message', handler);
        resolve(latestDiag);
      }, 1200);

      function handler(event) {
        var data = event.data;
        if (!data || data.channel !== MSG_FROM_PAGE) return;
        if (data.type === 'DIAG_RESPONSE' && data.requestId === requestId) {
          clearTimeout(timeout);
          window.removeEventListener('message', handler);
          latestDiag = data.report;
          resolve(data.report);
        }
      }
      window.addEventListener('message', handler);
      window.postMessage({
        channel: MSG_TO_PAGE,
        type: 'GET_DIAG',
        requestId: requestId
      }, '*');
    });
  }

  // 响应 popup / background 的查询
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg.action === 'getCurrentVideo') {
      requestPageState().then(function (video) {
        sendResponse({ success: true, video: video });
      }).catch(function (err) {
        sendResponse({ success: false, error: String(err) });
      });
      return true; // 保持消息通道开放
    }

    if (msg.action === 'getDiag') {
      requestDiag().then(function (report) {
        sendResponse({ success: true, report: report });
      }).catch(function (err) {
        sendResponse({ success: false, error: String(err) });
      });
      return true;
    }

    if (msg.action === 'getCachedVideo') {
      sendResponse({ success: true, video: currentVideo });
      return false;
    }
  });
})();
