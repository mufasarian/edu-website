// Run against a fresh test server: CLASSROOM_DB=/tmp/classroom-ui.sqlite3 python3 server.py --port 8082
// NODE_PATH must resolve Playwright; browser binary can be set with CHROMIUM_PATH.
const {chromium}=require('playwright'),fs=require('fs'),assert=require('node:assert/strict');
const bank=JSON.parse(fs.readFileSync(require('path').join(__dirname,'../questions.json')));
const base=process.env.TEST_URL||'http://127.0.0.1:8082';
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});
 const teacherContext=await browser.newContext(),studentContext=await browser.newContext(),anotherContext=await browser.newContext();
 const t=await teacherContext.newPage(),s=await studentContext.newPage(),other=await anotherContext.newPage();
 const errors=[];for(const p of [t,s,other])p.on('pageerror',e=>errors.push(e.message));
 await t.goto(base);await t.locator('#teacher-tab').click();
 await t.locator('#teacher-pin').fill('0000');await t.locator('#teacher-login-form button').click();await t.locator('#teacher-login-error').getByText('Мұғалім коды қате.').waitFor();
 await t.locator('#teacher-pin').fill('1234');await t.locator('#teacher-login-form button').click();await t.locator('#pin-dialog').waitFor({state:'visible'});await t.locator('#cancel-pin').click();await t.locator('#teacher-home').waitFor({state:'visible'});
 await t.locator('#change-pin').click();await t.locator('#current-pin').fill('1234');await t.locator('#new-pin').fill('9876');await t.locator('#repeat-pin').fill('9875');await t.locator('#pin-form button[type=submit]').click();await t.locator('#pin-error').getByText('Жаңа кодтар сәйкес келмейді.').waitFor();await t.locator('#repeat-pin').fill('9876');await t.locator('#pin-form button[type=submit]').click();await t.locator('#pin-dialog').waitFor({state:'hidden'});
 await t.locator('#teacher-logout').click();await t.locator('#teacher-login').waitFor({state:'visible'});await t.locator('#teacher-pin').fill('1234');await t.locator('#teacher-login-form button').click();await t.locator('#teacher-login-error').getByText('Мұғалім коды қате.').waitFor();await t.locator('#teacher-pin').fill('9876');await t.locator('#teacher-login-form button').click();await t.locator('#teacher-home').waitFor({state:'visible'});
 console.log('PASS: teacher login, wrong PIN, mismatch, PIN change, old rejected, new accepted');
 await s.goto(base);await s.locator('#student-name').fill('Сынақ Аружан');await s.locator('#student-class').selectOption('7 «Ә»');await s.locator('#student-pin').fill('4567');await s.locator('#student-register-btn').click();await s.locator('#student-home').waitFor({state:'visible'});await s.locator('#start-card button').click();await s.locator('#exam').waitFor({state:'visible'});
 await s.locator('#next-question').click();await s.locator('#question-error').getByText('Алдымен жауапты толық енгізіңіз немесе таңдаңыз.').waitFor();
 async function answerCurrent(page,wrong=false){
  const data=await page.evaluate(()=>({q:attempt.questions[attempt.position],id:attempt.trackId}));const q=bank.tracks[data.id].questions.find(x=>x.id===data.q.id);
  if(q.options)await page.locator('.choice').nth(wrong?(q.correct+1)%q.options.length:q.correct).click();
  else if(q.type==='formula_input')await page.locator('#formula-answer').fill(wrong?'=0':q.acceptedAnswers[0]);
  else {let index=0;for(const row of q.tableRows)for(const cell of row)if(typeof cell==='object')await page.locator('#question-input select').nth(index++).selectOption(wrong?cell.options.find(x=>x!==cell.answer):cell.answer);}
 }
 await answerCurrent(s);await s.locator('#next-question').click();await s.waitForFunction(()=>attempt.position===1);
 await t.waitForFunction(()=>teacher?.attempts.some(a=>a.studentName==='Сынақ Аружан'&&a.position===1));
 let row=t.locator('#teacher-rows tr').filter({hasText:'Сынақ Аружан'});await row.getByText('2 / 30',{exact:true}).waitFor();
 await s.reload();await s.locator('#student-home').waitFor({state:'visible'});await s.locator('#start-card button').click();await s.waitForFunction(()=>attempt.position===1);
 // A second browser, with the same account, sees the same saved work.
 await other.goto(base);await other.locator('#student-name').fill('Сынақ Аружан');await other.locator('#student-class').selectOption('7 «Ә»');await other.locator('#student-pin').fill('4567');await other.locator('#student-login-btn').click();await other.locator('#student-home').waitFor({state:'visible'});assert.match(await other.locator('#start-card').innerText(),/2\/30/);
 console.log('PASS: separate teacher sees current question, student reload and cross-device account resume');
 const total=30;
 for(let i=1;i<total;i++){
  await answerCurrent(s,i===1);await s.locator('#next-question').click();if(i<total-1)await s.waitForFunction(i=>attempt.position===i+1,i);else await s.locator('#student-result').waitFor({state:'visible'});
 }
 assert.match(await s.locator('#student-result').innerText(),/29 \/ 30/);
 await s.locator('#student-result button').first().click();await s.locator('#student-home').waitFor({state:'visible'});assert.match(await s.locator('#student-stats').innerText(),/97%/);assert.match(await s.locator('#student-history').innerText(),/29\/30/);
 await t.waitForFunction(()=>teacher?.attempts.some(a=>a.status==='completed'&&a.studentName==='Сынақ Аружан'));row=t.locator('#teacher-rows tr').filter({hasText:'Сынақ Аружан'});await row.getByText('Аяқтады',{exact:true}).waitFor();await row.getByRole('button',{name:'Талдау',exact:true}).click();await t.locator('#detail-dialog').waitFor({state:'visible'});assert.equal(await t.locator('#teacher-detail .review').count(),30);await t.locator('#close-detail').click();
 await t.locator('#filter-class').selectOption('8 «Д»');assert.match(await t.locator('#teacher-rows').innerText(),/оқушы жоқ/);await t.locator('#filter-class').selectOption('7 «Ә»');
 const download=t.waitForEvent('download');await t.locator('#download-csv').click();await(await download).saveAs('/tmp/classroom-ui.csv');assert.match(fs.readFileSync('/tmp/classroom-ui.csv','utf8'),/Сынақ Аружан/);
 await row.getByRole('button',{name:'Қайта орындауға рұқсат'}).click();await s.reload();await s.locator('#start-card button').getByText('Қайта орындауды бастау').waitFor();
 console.log('PASS: completion, 29/30 server grading, personal statistics, teacher detail, class filter, CSV, retake permission');
 await s.setViewportSize({width:390,height:844});assert.equal(await s.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await s.screenshot({path:'/workspace/output/student-account.png',fullPage:true});await t.setViewportSize({width:1440,height:1000});await t.screenshot({path:'/workspace/output/teacher-account.png',fullPage:true});
 assert.deepEqual(errors,[]);console.log('PASS: mobile width and zero JavaScript errors');await browser.close();
})().catch(e=>{console.error(e);process.exit(1);});
