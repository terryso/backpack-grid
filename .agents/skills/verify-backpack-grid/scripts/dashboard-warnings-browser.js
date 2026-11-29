// Template filled with the generated loopback URL and evidence path by dashboard-warnings.cjs.
const base = __BASE__;
const evidence = __EVIDENCE__;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Refusing non-loopback URL');
const fs = await import('node:fs/promises');
const task = await taskSpace('Backpack synthetic warning acceptance');
console.log(`SPACE_ID ${task.spaceId}`);
  const page = task.page('p1');
  const cases = [
    {name:'risk-warning', present:'风控熔断已锁'},
    {name:'risk-recovered', absent:'风控熔断已锁'},
    {name:'create-warning', present:'建格结果未知 1 · 需人工核对', banner:true},
    {name:'create-recovered', absent:'建格结果未知', banner:false},
    {name:'stop-warning', present:'停格结果待核对 1'},
    {name:'stop-recovered', absent:'停格结果待核对'}
  ];
  const results=[];
  for (const item of cases) {
    await page.goto(`${base}/case/${item.name}`);
    await page.waitForFunction(() => document.querySelector('#content')?.textContent.includes('1,000.00'), undefined, {timeout:10000});
    const observed=await page.evaluate(() => ({content:document.querySelector('#content').innerText,banner:document.querySelector('#unknownCreateBanner').innerText,hidden:document.querySelector('#unknownCreateBanner').hidden}));
    if (item.present && !observed.content.includes(item.present)) throw new Error(`${item.name}: missing ${item.present}`);
    if (item.absent && observed.content.includes(item.absent)) throw new Error(`${item.name}: warning remains`);
    if (item.absent && !observed.content.includes('风控正常')) throw new Error(`${item.name}: expected normal status after synthetic recovery`);
    if (item.banner === true && (observed.hidden || !observed.banner.includes('TEST-PERP') || !observed.banner.includes('需人工核对'))) throw new Error('Missing create warning banner');
    if (item.banner === false && !observed.hidden) throw new Error('Create warning banner remains visible');
    if (item.present && observed.content.includes('风控正常')) throw new Error(`${item.name}: warning incorrectly marked healthy`);
    await fs.writeFile(`${evidence}/${item.name}.browser.txt`, await page.snapshot({scope:'full_page'}));
    await page.screenshot({path:`${evidence}/${item.name}.png`});
    results.push({scenario:item.name, expected:item.present || `absent ${item.absent}`,bannerHidden:observed.hidden});
  }
  await fs.writeFile(`${evidence}/browser-results.json`,JSON.stringify(results,null,2));
  console.log(JSON.stringify({synthetic:true,results}));
