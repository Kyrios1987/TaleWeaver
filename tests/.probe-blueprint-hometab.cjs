// 只读探针 2：蓝本 nav-item home 项完整模板 + CSS 样式
const fs = require('fs');
const s = fs.readFileSync('C:/Users/1/AppData/Local/Temp/tw-asar/app/out/renderer/assets/index-BFTmGrbD.js', 'utf8');
console.log('=== nav-item 模板段（@36238 起 2600 字）===');
console.log(s.slice(36238, 39200).replace(/\n/g, ' '));
// CSS：找含 nav-item 的 css 文件
const dir = 'C:/Users/1/AppData/Local/Temp/tw-asar/app/out/renderer/assets';
for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.css'))) {
  const c = fs.readFileSync(dir + '/' + f, 'utf8');
  if (c.includes('nav-item')) {
    console.log('\n=== CSS 文件: ' + f + ' ===');
    // 打 nav-item 相关规则
    const re = /[^{}]*nav-item[^{}]*\{[^}]*\}/g;
    let m, n = 0;
    while ((m = re.exec(c)) && n < 40) { console.log(m[0].trim()); n++; }
    const re2 = /[^{}]*(item-inner|nav-list|nav-wrap)[^{}]*\{[^}]*\}/g;
    n = 0;
    while ((m = re2.exec(c)) && n < 25) { console.log(m[0].trim()); n++; }
  }
}
