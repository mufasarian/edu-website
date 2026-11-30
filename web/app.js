'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const show=(id,on=true)=>$(id).hidden=!on;
let config, me=null, attempt=null, teacher=null, role='student', clock=null, saveQueue=Promise.resolve(), saveDebounce, teacherBusy=false, watchedAttempt=null;
async function api(path,body){
 const r=await fetch('/api/'+path,{credentials:'same-origin',headers:body?{'Content-Type':'application/json'}:{},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
 const data=await r.json();if(!r.ok){const e=Error(data.error||'Сервер қатесі.');e.status=r.status;throw e;}return data;
}
function notify(text,type='success'){ $('notice').textContent=text;$('notice').className='notice '+type;show('notice'); }
function bind(id,fn,event='click'){$(id).addEventListener(event,fn);}
function button(text,fn,cls=''){const b=document.createElement('button');b.type='button';b.textContent=text;b.className=cls;b.addEventListener('click',fn);return b;}
function stat(label,value){return `<div class="stat"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;}
function setRole(next){role=next;show('student-view',next==='student');show('teacher-view',next==='teacher');$('student-tab').classList.toggle('selected',next==='student');$('teacher-tab').classList.toggle('selected',next==='teacher');show('notice',false);if(next==='teacher'&&teacher)refreshTeacher();}
function duration(seconds){return `${Math.floor(seconds/60)} мин ${Math.max(0,seconds%60)} сек`;}
async function loadMe(force=true){const data=await api('student/me');me=data;if(force||!$('student-home').hidden)renderHome();}
function renderHome(){
 show('student-login',!me);show('student-home',!!me);show('exam',false);show('student-result',false);clearInterval(clock);
 if(!me)return;
 const s=me.student,done=me.attempts.filter(a=>a.status==='completed'),active=me.attempts.find(a=>a.status==='active');
 $('student-heading').textContent=s.name;$('student-subheading').textContent=s.className+' · Жеке нәтижелер мен оқу барысы';
 const avg=done.length?Math.round(done.reduce((x,a)=>x+a.percentage,0)/done.length):0;
 $('student-stats').innerHTML=stat('Аяқталған жұмыс',done.length)+stat('Орташа нәтиже',avg+'%')+stat('Дұрыс жауап',done.reduce((x,a)=>x+a.score,0)) +stat('Жұмсалған уақыт',duration(done.reduce((x,a)=>x+a.durationSec,0)));
 const tr=config.tracks.find(t=>t.id===(s.className.startsWith('7')?'grade7':'grade8'));
 $('start-card').innerHTML=`<h2>${esc(tr.title)}</h2><p>${tr.total} тапсырма · 45 минут · Жауаптар мен ағымдағы сұрақ серверде сақталады.</p>`;
 if(active)$('start-card').append(button(`Жалғастыру · ${active.position+1}/${active.total} сұрақ`,startExam,'primary'));
 else if(!done.length||me.allowRetry)$('start-card').append(button(me.allowRetry?'Қайта орындауды бастау':'Жұмысты бастау',startExam,'primary'));
 else $('start-card').insertAdjacentHTML('beforeend','<p>Жұмыс аяқталған. Төменде нәтижені көріңіз. Қайта орындауға мұғалім рұқсат береді.</p>');
 const history=$('student-history');history.replaceChildren();
 if(!done.length)history.innerHTML='<div class="card empty">Аяқталған жұмыс әлі жоқ. Алғашқы нәтижеңіз осында көрінеді.</div>';
 done.forEach(a=>{const row=document.createElement('div');row.className='history-row';row.innerHTML=`<div><strong>${esc(a.trackTitle)}</strong><p>${esc(a.dateStr)} · ${duration(a.durationSec)}</p></div><strong>${a.score}/${a.total} · ${a.percentage}%</strong>`;row.append(button('Нәтижені көру',()=>displayResult(a)));history.append(row);});
}
async function studentLogin(register=false){
 const f=$('student-login-form');if(!f.reportValidity())return;
 const buttons=[...f.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);$('student-login-error').textContent='';
 try{await api('student/login',{name:$('student-name').value,className:$('student-class').value,pin:$('student-pin').value,register});$('student-pin').value='';await loadMe();}
 catch(e){$('student-login-error').textContent=e.message;}finally{buttons.forEach(b=>b.disabled=false);}
}
async function startExam(){
 try{attempt=await api('student/start',{});show('student-home',false);show('student-result',false);show('exam');show('notice',false);renderQuestion();tick();clearInterval(clock);clock=setInterval(tick,1000);}
 catch(e){notify(e.message,'error');}
}
function tick(){
 if(!attempt||attempt.status!=='active')return;
 const remaining=Math.max(0,Math.ceil(attempt.deadline-Date.now()/1000));$('timer').textContent=`${String(Math.floor(remaining/60)).padStart(2,'0')}:${String(remaining%60).padStart(2,'0')}`;$('timer').classList.toggle('danger',remaining<300);
 if(!remaining){clearInterval(clock);persist(true).catch(e=>notify(e.message,'error'));}
}
function renderQuestion(){
 const q=attempt.questions[attempt.position],resp=attempt.responses[attempt.position];
 $('exam-student').textContent=me.student.name+' · '+me.student.className;$('exam-track').textContent=attempt.trackTitle;
 $('question-counter').textContent=`Сұрақ ${attempt.position+1} / ${attempt.total}`;$('progress-fill').style.width=(attempt.position/attempt.total*100)+'%';
 $('question-objective').textContent=q.objective.replace(/^\s*•\s*/,'');$('question-prompt').innerHTML=q.prompt;
 $('question-visual').innerHTML=q.visualHtml||'';$('question-error').textContent='';const box=$('question-input');box.replaceChildren();
 if(q.options){const list=document.createElement('div');list.className='choices';q.options.forEach((text,i)=>{const b=button('',()=>{attempt.responses[attempt.position]=i;renderQuestion();scheduleSave();},'choice'+(resp===i?' selected':''));b.innerHTML=`<span>${String.fromCharCode(65+i)}</span><div>${esc(text)}</div>`;b.setAttribute('aria-pressed',String(resp===i));list.append(b);});box.append(list);}
 else if(q.type==='formula_input'){
 const label=document.createElement('label');label.textContent='Excel формуласы';const input=document.createElement('input');input.id='formula-answer';input.placeholder='=...';input.maxLength=2000;input.autocomplete='off';input.spellcheck=false;input.value=resp||'';input.addEventListener('input',()=>{attempt.responses[attempt.position]=input.value;scheduleSave();});label.append(input);box.append(label);
 }else{
 const wrap=document.createElement('div');wrap.className='scroll';const table=document.createElement('table');table.innerHTML='<thead><tr>'+q.tableHeaders.map(t=>`<th>${esc(t)}</th>`).join('')+'</tr></thead>';const tbody=document.createElement('tbody');
 q.tableRows.forEach(row=>{const tr=document.createElement('tr');row.forEach(c=>{const td=document.createElement('td');if(typeof c==='object'){const select=document.createElement('select');select.setAttribute('aria-label',row[0]+' · '+q.tableHeaders[row.indexOf(c)]);select.add(new Option('Таңдаңыз',''));c.options.forEach(o=>select.add(new Option(o,o)));select.value=resp?.[c.inputId]||'';select.addEventListener('change',()=>{const r={...(attempt.responses[attempt.position]||{})};if(select.value)r[c.inputId]=select.value;else delete r[c.inputId];attempt.responses[attempt.position]=r;scheduleSave();});td.append(select);}else td.textContent=c;tr.append(td);});tbody.append(tr);});table.append(tbody);wrap.append(table);box.append(wrap);
 }
 $('next-question').textContent=attempt.position===attempt.total-1?'Жұмысты аяқтау ✓':'Сақтау және келесі →';
}
function isAnswered(q,r){if(q.options)return Number.isInteger(r);if(q.type==='formula_input')return typeof r==='string'&&r.trim().startsWith('=')&&r.trim().length>=2;return r&&q.tableRows.flat().filter(c=>typeof c==='object').every(c=>r[c.inputId]);}
function scheduleSave(){clearTimeout(saveDebounce);$('save-status').textContent='Сақталуда…';saveDebounce=setTimeout(()=>persist().catch(e=>notify(e.message,'error')),450);}
function persist(finish=false,advance=false){
 clearTimeout(saveDebounce);
 const job=async()=>{
  if(!attempt||attempt.status!=='active')return;
  const id=attempt.id;
  $('save-status').textContent='Сақталуда…';
  const next=advance?Math.min(attempt.position+1,attempt.total-1):attempt.position;
  try{
   const a=await api('student/'+(finish?'finish':'progress'),{id,responses:attempt.responses,position:next,revision:attempt.revision});
   if(!attempt||attempt.id!==id)return;
   attempt.revision=a.revision;
   if(a.status==='completed'){attempt=a;clearInterval(clock);me.attempts=[a,...me.attempts.filter(x=>x.id!==a.id)];me.allowRetry=false;displayResult(a);return;}
   attempt.position=a.position;$('save-status').textContent='✓ Серверде сақталды';if(advance)renderQuestion();
  }catch(e){$('save-status').textContent='Сақталмады — қайта көріңіз';throw e;}
 };
 const task=saveQueue.then(job,job);saveQueue=task.catch(()=>{});return task;
}
async function nextQuestion(){
 if(!isAnswered(attempt.questions[attempt.position],attempt.responses[attempt.position])){$('question-error').textContent='Алдымен жауапты толық енгізіңіз немесе таңдаңыз.';return;}
 const btn=$('next-question');btn.disabled=true;$('question-input').inert=true;
 try{await persist(attempt.position===attempt.total-1,true);}catch(e){$('question-error').textContent=e.message;}
 finally{btn.disabled=false;$('question-input').inert=false;}
}
function reviewHTML(a){return `<div class="result-banner"><span class="eyebrow">ЖҰМЫС АЯҚТАЛДЫ</span><h1>${esc(a.trackTitle)}</h1><strong>${a.percentage}%</strong><p>${a.score} / ${a.total} дұрыс жауап · ${duration(a.durationSec)}</p><p class="muted">${esc(a.dateStr)} · Жаттығу нәтижесі</p></div><h2>Тапсырмалар бойынша талдау</h2>`+(a.breakdown||[]).map(b=>`<article class="review ${b.isCorrect?'correct':''}"><span class="eyebrow">${b.qNum}. ${b.isCorrect?'✓ Дұрыс':'Қайта қараңыз'}</span><h3>${b.prompt}</h3><p>Сіздің жауабыңыз: <strong>${esc(b.userText)}</strong></p><p>Дұрыс жауап: <strong>${esc(b.correctText)}</strong></p><p class="muted">${b.explanation}</p></article>`).join('');}
function displayResult(a){show('student-home',false);show('exam',false);show('student-result');$('student-result').innerHTML=reviewHTML(a);$('student-result').prepend(button('← Менің жеке кабинетім',async()=>{try{await loadMe();}catch(e){notify(e.message,'error');}}));window.scrollTo(0,0);}
async function teacherLogin(e){
 e.preventDefault();$('teacher-login-error').textContent='';const btn=$('teacher-login-form').querySelector('button');btn.disabled=true;
 try{const r=await api('teacher/login',{pin:$('teacher-pin').value});$('teacher-pin').value='';teacher=r;show('teacher-login',false);show('teacher-home');await refreshTeacher();if(r.mustChange)openPin();}
 catch(e){$('teacher-login-error').textContent=e.message;}finally{btn.disabled=false;}
}
async function refreshTeacher(){
 if(!teacher||teacherBusy)return;teacherBusy=true;
 try{teacher=await api('teacher/dashboard');renderTeacher();if(watchedAttempt&&$('detail-dialog').open)await updateDetail(watchedAttempt);$('teacher-updated').textContent='Соңғы жаңарту: '+new Date().toLocaleTimeString('kk-KZ',{timeZone:'Asia/Almaty'});}
 catch(e){$('teacher-updated').textContent=e.status===401?'Сеанс аяқталды. Қайта кіріңіз.':'Байланыс үзілді. Соңғы алынған деректер көрсетілген.';if(e.status===401){teacher=null;show('teacher-home',false);show('teacher-login');}}
 finally{teacherBusy=false;}
}
function teacherRows(){
 const cls=$('filter-class').value,status=$('filter-status').value,search=$('filter-search').value.trim().toLocaleLowerCase();
 const rows=teacher.attempts.map(a=>({...a}));
 teacher.students.filter(s=>!teacher.attempts.some(a=>a.studentId===s.id)).forEach(s=>rows.push({studentId:s.id,studentName:s.name,studentClass:s.className,status:'not_started'}));
 return rows.filter(a=>(!cls||a.studentClass===cls)&&(!status||a.status===status)&&(!search||a.studentName.toLocaleLowerCase().includes(search)));
}
function renderTeacher(){
 if(!teacher?.students)return;
 show('default-pin-warning',teacher.mustChange);
 const active=teacher.attempts.filter(a=>a.status==='active'),done=teacher.attempts.filter(a=>a.status==='completed');
 $('teacher-stats').innerHTML=stat('Тіркелген оқушы',teacher.students.length)+stat('Орындап жатыр',active.length)+stat('Аяқталған жұмыс',done.length)+stat('Орташа нәтиже',done.length?Math.round(done.reduce((s,a)=>s+a.percentage,0)/done.length)+'%':'—');
 const rows=$('teacher-rows');rows.replaceChildren();
 for(const a of teacherRows()){
  const tr=document.createElement('tr');const status=a.status==='completed'?'Аяқтады':a.status==='active'?(a.online?'Орындап жатыр · байланыста':'Орындауда · байланыс жоқ'):'Бастамады';
  const seconds=a.updated?Math.max(0,Math.floor(Date.now()/1000-a.updated)):0;
  tr.innerHTML=`<td>${esc(a.studentName)}<small>${esc(a.trackTitle||'Жұмыс әлі басталмаған')}</small></td><td>${esc(a.studentClass)}</td><td><span class="badge ${a.status==='completed'?'done':a.online?'':'off'}">${status}</span></td><td>${a.status==='active'?`${a.position+1} / ${a.total}`:a.status==='completed'?`${a.total} / ${a.total}`:'—'}</td><td>${a.total?`${a.answered} / ${a.total}`:'—'}</td><td>${a.status==='completed'?`${a.score}/${a.total} · ${a.percentage}%`:'—'}</td><td>${a.updated?(seconds<20?'Қазір':duration(seconds)+' бұрын'):'—'}</td>`;
  const actions=document.createElement('td');
  if(a.status==='completed'){
   actions.append(button('Талдау',async()=>{try{const detail=await api('teacher/attempt',{id:a.id});$('teacher-detail').innerHTML=`<h2>${esc(a.studentName)} · ${esc(a.studentClass)}</h2>`+reviewHTML(detail);$('detail-dialog').showModal();}catch(e){notify(e.message,'error');}}));
   actions.append(button('Қайта орындауға рұқсат',async()=>{try{await api('teacher/retry',{studentId:a.studentId});notify(a.studentName+' үшін қайта орындауға рұқсат берілді.');}catch(e){notify(e.message,'error');}},'retry'));
  } else if(a.status==='active') actions.append(button('Ағымдағы сұрақ',()=>openActiveDetail(a.id)));
  else actions.textContent='—';tr.append(actions);rows.append(tr);
 }
 if(!rows.children.length)rows.innerHTML='<tr><td colspan="8" class="empty">Таңдалған сүзгіде оқушы жоқ.</td></tr>';
}

async function openActiveDetail(id){
 try{watchedAttempt=id;await updateDetail(id);$('detail-dialog').showModal();}catch(e){notify(e.message,'error');}
}
async function updateDetail(id){
 const a=await api('teacher/attempt',{id});
 const owner=teacher.attempts.find(x=>x.id===id);
 const heading=`<h2>${esc(owner?.studentName||'')} · ${esc(owner?.studentClass||'')}</h2>`;
 if(a.status==='completed'){$('teacher-detail').innerHTML=heading+reviewHTML(a);watchedAttempt=null;return;}
 const q=a.questions[a.position],r=a.responses[a.position];
 const text=q.options?(Number.isInteger(r)?q.options[r]:'Әлі таңдалмаған'):q.type==='formula_input'?(r||'Әлі енгізілмеген'):(r?Object.values(r).join(' · '):'Әлі толтырылмаған');
 $('teacher-detail').innerHTML=heading+`<p class="live-badge">Ағымдағы сұрақ ${a.position+1} / ${a.total} · жауап берді: ${a.answered}</p><h3>${q.prompt}</h3>${q.visualHtml||''}<p>Оқушының осы сұрақтағы жауабы: <strong>${esc(text)}</strong></p><p class="hint">Деректер әр 3 секунд сайын жаңарады.</p>`;
}

function openPin(){$('pin-form').reset();$('pin-error').textContent='';$('pin-dialog').showModal();}
async function savePin(e){
 e.preventDefault();$('pin-error').textContent='';if($('new-pin').value!==$('repeat-pin').value){$('pin-error').textContent='Жаңа кодтар сәйкес келмейді.';return;}
 try{await api('teacher/pin',{current:$('current-pin').value,pin:$('new-pin').value});$('pin-dialog').close();notify('Мұғалімнің жаңа коды серверде сақталды.');await refreshTeacher();}
 catch(e){$('pin-error').textContent=e.message;}
}
function csvCell(value){let s=String(value??'');if(/^[=+@\-\t\r]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';}
function downloadCSV(){
 const rows=teacherRows();const csv='\uFEFF'+[['Оқушы','Сынып','Күйі','Сұрақ','Жауап берді','Дұрыс','Барлығы','Пайызы','Күні'],...rows.map(a=>[a.studentName,a.studentClass,a.status,a.status==='active'?a.position+1:'',a.answered,a.score,a.total,a.percentage,a.dateStr])].map(r=>r.map(csvCell).join(';')).join('\r\n');
 const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download='informatika-synyp.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function init(){
 bind('student-tab',()=>setRole('student'));bind('teacher-tab',()=>setRole('teacher'));
 bind('student-login-form',e=>{e.preventDefault();studentLogin();},'submit');bind('student-register-btn',()=>studentLogin(true));
 bind('teacher-login-form',teacherLogin,'submit');bind('pin-form',savePin,'submit');bind('change-pin',openPin);bind('cancel-pin',()=>$('pin-dialog').close());
 bind('next-question',nextQuestion);bind('pause-exam',async()=>{try{await persist();await loadMe();}catch(e){notify(e.message,'error');}});
 bind('student-logout',async()=>{try{await api('student/logout',{});me=null;attempt=null;renderHome();}catch(e){notify(e.message,'error');}});
 bind('teacher-logout',async()=>{try{await api('teacher/logout',{});teacher=null;show('teacher-home',false);show('teacher-login');}catch(e){notify(e.message,'error');}});
 ['filter-class','filter-status'].forEach(id=>bind(id,renderTeacher,'change'));bind('filter-search',renderTeacher,'input');bind('download-csv',downloadCSV);bind('close-detail',()=>{watchedAttempt=null;$('detail-dialog').close();});
 try{
  config=await api('config');config.classes.forEach(c=>{$('student-class').add(new Option(c,c));$('filter-class').add(new Option(c,c));});
  config.cards.forEach(([name,key,desc,example])=>{const d=document.createElement('details');d.className='flashcard';d.innerHTML=`<summary>${esc(name)} <kbd>${esc(key)}</kbd></summary><p>${esc(desc)}</p><p class="muted">${esc(example)}</p>`;$('cards-grid').append(d);});
  try{await loadMe();}catch(e){if(e.status!==401)throw e;}
  try{teacher=await api('teacher/dashboard');show('teacher-login',false);show('teacher-home');renderTeacher();}catch(e){if(e.status!==401)throw e;}
 }catch(e){notify(e.message||'Серверге қосылу мүмкін болмады.','error');}
 setInterval(()=>{if(role==='teacher')refreshTeacher();},3000);
 setInterval(()=>{if(attempt?.status==='active'&&!$('exam').hidden)persist().catch(()=>{});},8000);
 setInterval(async()=>{if(me&&!$('student-home').hidden){try{await loadMe(false);}catch{}}},10000);
}
init();
