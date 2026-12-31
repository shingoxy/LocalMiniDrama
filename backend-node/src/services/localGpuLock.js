// 本机 GPU 互斥锁：串行化 ComfyUI 生图/视频与 Tela H3 子进程，避免 12GB 显存争抢 OOM
let chain = Promise.resolve();

function withLock(fn) {
  const run = chain.then(() => fn(), () => fn());
  // 确保单次任务失败不会中断后续排队任务
  chain = run.catch(() => {});
  return run;
}

module.exports = { withLock };
