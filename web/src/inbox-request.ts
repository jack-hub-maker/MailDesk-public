export async function request<T>(path:string,onExpired:()=>void,options:RequestInit={}):Promise<T> {
  const response = await fetch('/api/'+path,{...options,cache:'no-store'});
  if (response.status===401) { onExpired(); throw new Error('请重新登录'); }
  if (response.status===404) throw new Error('这条记录已失效，请刷新列表');
  if (response.status===429) throw new Error('操作较频繁，请稍后再试');
  if (!response.ok) throw Object.assign(new Error((await response.json()).error ?? '请求失败，请重试'),{status:response.status});
  return response.json();
}
