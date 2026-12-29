import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function openFirefox(testFile) {
  const { PLAYWRIGHT_MODULE, FIREFOX_BIN, EXAM_HUB_REQUIRE_BROWSER } = process.env;
  function missingBrowser(reason) {
    const message = reason + '。请安装 Playwright 和 Firefox，或设置 PLAYWRIGHT_MODULE 与 FIREFOX_BIN。';
    if (PLAYWRIGHT_MODULE || FIREFOX_BIN || EXAM_HUB_REQUIRE_BROWSER === '1') throw new Error(message);
    console.warn('SKIP ' + testFile + ' · ' + message);
    process.exit(77);
  }
  let driver = PLAYWRIGHT_MODULE;
  if (!driver) {
    try { driver = import.meta.resolve('playwright'); }
    catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      missingBrowser('未找到 playwright 模块');
    }
  }
  const { firefox } = await import(isAbsolute(driver) ? pathToFileURL(driver).href : driver);
  if (!FIREFOX_BIN && !statSync(firefox.executablePath(), { throwIfNoEntry: false })) {
    missingBrowser('未找到 Playwright 的 Firefox 可执行文件');
  }
  return () => firefox.launch({ executablePath: FIREFOX_BIN });
}
