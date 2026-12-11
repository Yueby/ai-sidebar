/**
 * 权限架构(用户拍板):全部权限随安装授予,不采用运行时授权流程(2026-09 备案)。
 * - host <all_urls> 为 screenshot_page(captureVisibleTab)的硬要求(Chrome 只认 <all_urls>/activeTab,
 *   站点级通配不够);read/click/fill 依赖的 content_scripts 宿主访问本就随安装自动授予
 * - 「允许运行用户脚本」开关(Chrome 138+)无 API 可代开,仅能检测+引导
 */

/** 直达扩展详情页(「允许运行用户脚本」开关所在;Chrome 无 API 可代开,只能引导) */
export function openExtensionDetails(): void {
  void browser.tabs.create({ url: `chrome://extensions/?id=${browser.runtime.id}` });
}
