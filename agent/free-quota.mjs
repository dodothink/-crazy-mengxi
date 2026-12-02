// 梦溪·回声 Agent 的 OpenRouter 免费请求共享额度。
// 计数在发送前写入本机 SQLite，UTC 日期切换自动归零；失败、重试、重启都会保留已用次数。
// 范围：只统计本机同一运行目录（同一 agent.sqlite）里的请求。其他应用、其他电脑或
// 直接使用同一 OpenRouter 密钥但绕过本服务的调用无法纳入本地计数；OpenRouter 控制台
// 的账户级用量才是最终事实。
export const FREE_DAILY_LIMIT=1000;
const KEY='openrouterFreeUsage.v1';
export const utcDay=now=>new Date(now).toISOString().slice(0,10);
export function freeQuota(store,now=Date.now()){
 const day=utcDay(now),u=store.get(KEY,{day,count:0});
 const count=u?.day===day&&Number.isSafeInteger(u.count)&&u.count>=0?u.count:0;
 return {day,count,limit:FREE_DAILY_LIMIT,remaining:Math.max(0,FREE_DAILY_LIMIT-count),scope:'本机同一运行目录内的 Agent 请求；其他客户端调用不在本地计数内'};
}
export function reserveFreeRequest(store,now=Date.now()){
 return store.transact(()=>{
  const day=utcDay(now),u=store.get(KEY,{day,count:0});
  const count=u?.day===day&&Number.isSafeInteger(u.count)&&u.count>=0?u.count:0;
  if(count>=FREE_DAILY_LIMIT)throw Error('今日 OpenRouter 免费请求已达 '+FREE_DAILY_LIMIT+' 次上限（UTC '+day+'）；本次不发送，也不切换到付费模型');
  store.set(KEY,{day,count:count+1});
  return count+1;
 });
}
