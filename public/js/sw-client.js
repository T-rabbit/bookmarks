/**
 * sw-client.js — Service Worker 注册与更新提示（v1.2 §18.1）
 *
 * - / 、/login 都调用 registerServiceWorker()
 * - 浏览器不支持 / 注册失败 / 非安全上下文 → 静默降级，绝不影响页面使用
 * - 新版本激活时 SW 会 postMessage({type:'bm:updated'})，这里用现有 toast 提示一次
 *   「页面已更新，刷新后生效」，**不自动刷新**（避免打断正在输入的内容）
 */

import { toast } from './toast.js';

const UPDATED_MESSAGE = '页面已更新，刷新后生效';
let notified = false;
let listening = false;

function listenForUpdates() {
  if (listening) return;
  listening = true;
  try {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = (event && event.data) || {};
      if (data.type !== 'bm:updated' || notified) return;
      notified = true;
      try {
        toast(UPDATED_MESSAGE, 'info', 4200);
      } catch {
        /* 提示失败不影响使用 */
      }
    });
  } catch {
    /* ignore */
  }
}

/**
 * 什么时候注册：**等首屏 load 之后**（再退避到浏览器空闲）。
 * 原因：install 阶段要预缓存 17 个文件，如果在页面 JS 执行期间就注册，
 * 在慢速链路上会和首屏自己的请求抢连接/带宽，首访反而变慢。
 * 首访不装缓存没关系——第二次访问前 SW 已就绪，我们保的是「重复访问快」。
 */
function scheduleAfterLoad(task) {
  const run = () => {
    if (typeof requestIdleCallback === 'function') {
      try {
        requestIdleCallback(task, { timeout: 2500 });
        return;
      } catch {
        /* 降级到定时器 */
      }
    }
    setTimeout(task, 0);
  };
  if (typeof window === 'undefined') return;
  if (document.readyState === 'complete') run();
  else window.addEventListener('load', run, { once: true });
}

export function registerServiceWorker() {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null;
  if (typeof window !== 'undefined' && window.isSecureContext === false) return null;

  // 监听更新消息要立刻挂上（已有 SW 在跑时，发版提示不能等）
  listenForUpdates();
  scheduleAfterLoad(() => {
    try {
      const askUpdate = () => {
        const controller = navigator.serviceWorker.controller;
        if (controller) {
          try {
            controller.postMessage({ type: 'bm:query-update' });
          } catch {
            /* ignore */
          }
        }
      };
      // 页面加载完再问一句：SW 可能在我们挂监听之前就完成了换代
      askUpdate();
      try {
        navigator.serviceWorker.addEventListener('controllerchange', askUpdate);
      } catch {
        /* ignore */
      }

      const registration = navigator.serviceWorker.register('/sw.js', { scope: '/' });
      if (registration && typeof registration.catch === 'function') {
        registration.catch(() => {
          /* 注册失败静默降级：页面照常走网络/HTTP 缓存 */
        });
      }
    } catch {
      /* ignore */
    }
  });
  return null;
}

export default registerServiceWorker;
