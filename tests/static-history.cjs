// Optional Playwright regression check against a static server serving the repository root.
// TEST_STATIC_URL defaults to http://127.0.0.1:8094. No live user data is used.
const {chromium}=require('playwright');const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']});const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(process.env.TEST_STATIC_URL||'http://127.0.0.1:8094');
 await page.locator('#student-name-input').fill('Аружан Тексеру');await page.locator('#student-class-select').selectOption('7 «А»');await page.evaluate(()=>startExam());
 const first=await page.evaluate(()=>({id:sessionQuestions[0].id,order:sessionQuestions.map(q=>q.id)}));
 async function answer(wrong=false){const q=await page.evaluate(()=>sessionQuestions[qIndex]);if(q.options)await page.locator('#exam-q-interaction button').nth(wrong?(q.correct+1)%q.options.length:q.correct).click();else if(q.type==='formula_input')await page.locator('#formula-answer-input').fill(wrong?'=0':q.acceptedAnswers[0]);else{let i=0;for(const row of q.tableRows)for(const cell of row)if(typeof cell==='object')await page.locator('#exam-q-interaction select').nth(i++).selectOption(wrong?cell.options.find(x=>x!==cell.answer):cell.answer);}}
 await answer();await page.reload();await page.locator('#history-draft button').waitFor();await page.locator('#history-draft button').click();assert.deepEqual(await page.evaluate(()=>sessionQuestions.map(q=>q.id)),first.order);assert.equal(await page.evaluate(()=>studentResponses[0]!==null),true);await page.evaluate(()=>handleNextStep());
 for(let i=1;i<30;i++){await answer(i===1);await page.evaluate(()=>handleNextStep());}
 await page.locator('#student-dashboard-card:not(.hidden)').waitFor();assert.equal(await page.locator('#history-list .history-answer').count(),30);assert.equal(await page.locator('#history-list .history-answer.correct').count(),29);assert.match(await page.locator('#history-stats').innerText(),/29 \/ 30/);assert.equal(await page.locator('#history-draft button').count(),0);assert.ok(await page.locator('#history-list .history-visual').count()>0);assert.match(await page.locator('#history-list').innerText(),/Сіздің жауабыңыз/);assert.match(await page.locator('#history-list').innerText(),/Түсіндірме/);
 await page.reload();assert.equal(await page.locator('#history-list .history-answer').count(),30);assert.match(await page.locator('#history-owner').innerText(),/Аружан Тексеру/);
 await page.locator('#student-name-input').fill('Басқа Оқушы');assert.equal(await page.locator('#history-list .history-answer').count(),0);await page.locator('#student-name-input').fill('Аружан Тексеру');await page.locator('#student-class-select').selectOption('7 «Ә»');assert.equal(await page.locator('#history-list .history-answer').count(),0);await page.locator('#student-class-select').selectOption('7 «А»');assert.equal(await page.locator('#history-list .history-answer').count(),30);
 const download=page.waitForEvent('download');await page.locator('#download-my-work').click();const file=await(await download).path();const data=JSON.parse(require('fs').readFileSync(file));assert.equal(data.records.length,1);assert.equal(data.records[0].breakdown.length,30);assert.equal(data.records[0].score,29);
 // Teacher-authorized retake must preserve the previous result in the personal history.
 await page.evaluate(()=>{const r=examRecords[0];resetStudentAttempt(r.id);});await page.locator('#cd-ok-btn').click();assert.equal(await page.evaluate(()=>examRecords.length),1);await page.evaluate(()=>startExam());assert.equal(await page.evaluate(()=>studentResponses.every(x=>x===null)),true);
 for(let i=0;i<30;i++){await answer();await page.evaluate(()=>handleNextStep());}
 assert.equal(await page.locator('#history-list .history-work').count(),2);assert.equal(await page.locator('#history-list .history-answer').count(),60);assert.match(await page.locator('#history-stats').innerText(),/59 \/ 60/);
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.deepEqual(errors,[]);
 console.log('PASS: full 30-question history, answers, visuals, explanations, 29/30 score, reload persistence, draft resume/order, student/class isolation, personal JSON, retake retains 60 answers, mobile, no JS errors');
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1);});
