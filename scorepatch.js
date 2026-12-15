/* scorepatch V67 - split Sales by Channel into Primary (Zoho-invoiced sell-in) + Secondary (consumer offtake), 3 windows each */
(function(){
  const SB_URL = 'https://cikyevecsuamzndxfpir.supabase.co/rest/v1/';
  const SB_KEY = 'sb_publishable_GOTgzhOGd5ZEhwRFqJhDOQ_LEAmPkRH';
  const BLACKLIST = ['probe','AUDIT_v11','TEST_DIAGNOSTIC'];
  const VERSION = 'V67';

  // V51: flag to mark our own DOM mutations so observer can skip them
  let __spSelfMutating = 0;
  console.log('scorepatch '+VERSION+' loaded');

  function istDate(d){ d=d||new Date(); return new Date(d.getTime()+5.5*3600*1000).toISOString().slice(0,10); }
  function monthBounds(){
    const now = new Date();
    const ist = new Date(now.getTime()+5.5*3600*1000);
    const y = ist.getUTCFullYear(), m = ist.getUTCMonth()+1;
    const first = y+'-'+String(m).padStart(2,'0')+'-01';
    const nY = m===12?y+1:y, nM = m===12?1:m+1;
    const nextFirst = nY+'-'+String(nM).padStart(2,'0')+'-01';
    return {first, nextFirst, ym: y+'-'+String(m).padStart(2,'0'), y, m};
  }
  function fyBounds(fyLabel){
    const num = parseInt((fyLabel||'FY27').replace(/\D/g,''), 10);
    const startYear = 2000 + num - 1;
    return {first: startYear + '-04-01', nextFirst: (startYear + 1) + '-04-01', label: 'FY'+num};
  }
  function prevMonthBounds(mb){
    const pY = mb.m===1?mb.y-1:mb.y, pM = mb.m===1?12:mb.m-1;
    const first = pY+'-'+String(pM).padStart(2,'0')+'-01';
    const nextFirst = mb.first;
    return {first, nextFirst, y:pY, m:pM};
  }
  function prevYearSameMonth(mb){
    const first = (mb.y-1)+'-'+String(mb.m).padStart(2,'0')+'-01';
    const nM = mb.m===12?1:mb.m+1;
    const nY = mb.m===12?mb.y:mb.y-1;
    const nextFirst = nY+'-'+String(nM).padStart(2,'0')+'-01';
    return {first, nextFirst};
  }
  async function sbGet(path){
    const r = await fetch(SB_URL+path, {headers:{apikey:SB_KEY, Authorization:'Bearer '+SB_KEY}});
    if (!r.ok) return [];
    try { return await r.json(); } catch(e){ return []; }
  }
  async function sumPage(table, col, filter){
    let sum=0, off=0;
    while(true){
      const rows = await sbGet(table+'?select='+col+(filter||'')+'&limit=1000&offset='+off);
      if (!Array.isArray(rows) || rows.length===0) break;
      rows.forEach(r=>{ sum += parseFloat(r[col]||0); });
      if (rows.length<1000) break;
      off += 1000;
    }
    return sum;
  }
  async function pagedAll(table, selectCols, filter){
    let rows=[], off=0;
    while(true){
      const chunk = await sbGet(table+'?select='+selectCols+(filter||'')+'&limit=1000&offset='+off);
      if (!Array.isArray(chunk) || chunk.length===0) break;
      rows = rows.concat(chunk);
      if (chunk.length<1000) break;
      off += 1000;
    }
    return rows;
  }
  // --- V31: credit notes helpers ---
  // A credit note in Zoho represents a cancelled/returned invoice. To mirror what
  // Zoho's "Sales by Customer" report shows, primary = sum(invoices) - sum(credit_notes).
  async function sumCreditNotes(filter){
    return await sumPage('zoho_credit_notes','total',filter||'');
  }
  async function creditNotesByCustomer(filter){
    return await pagedAll('zoho_credit_notes','customer_name,total,status',filter||'');
  }
  // Net primary from Zoho for a date range (optional customer_name regex applied in JS)
  async function zohoNetPrimary(range, customerFilterFn){
    const dateFilter = '&date=gte.'+range.first+'&date=lt.'+range.nextFirst;
    const [inv, cn] = await Promise.all([
      pagedAll('zoho_invoices','customer_name,total',dateFilter),
      pagedAll('zoho_credit_notes','customer_name,total',dateFilter)
    ]);
    const f = customerFilterFn || (()=>true);
    const invT = inv.filter(r=>f(r.customer_name||'')).reduce((s,r)=>s+parseFloat(r.total||0),0);
    const cnT = cn.filter(r=>f(r.customer_name||'')).reduce((s,r)=>s+parseFloat(r.total||0),0);
    return {invoiced: invT, cancelled: cnT, net: invT - cnT};
  }

  async function countDistinctOrders(table, col, filter){
    const set = new Set(); let off=0;
    while(true){
      const rows = await sbGet(table+'?select='+col+(filter||'')+'&limit=1000&offset='+off);
      if (!Array.isArray(rows) || rows.length===0) break;
      rows.forEach(r=> set.add(r[col]));
      if (rows.length<1000) break;
      off += 1000;
    }
    return set.size;
  }
  function inr(n){ if (n>=1e7) return 'INR '+(n/1e7).toFixed(2)+'Cr'; if (n>=1e5) return 'INR '+(n/1e5).toFixed(2)+'L'; if (n>=1000) return 'INR '+(n/1000).toFixed(1)+'K'; return 'INR '+Math.round(n); }
  function rupee(n){ return inr(n).replace('INR ', '₹'); }
  function monthNameShort(m){ return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m-1]; }
  function pctDelta(cur, prev){
    if (!prev || prev===0) return cur>0 ? '+∞' : '—';
    const d = (cur-prev)/prev*100;
    return (d>=0?'+':'')+d.toFixed(1)+'%';
  }

  // All-channel aggregate for current month
  async function loadAllChannel(mb){
    const dateF = '&date=gte.'+mb.first+'&date=lt.'+mb.nextFirst;
    const [shop, blink, mt, b2bInv, b2bCn, meta] = await Promise.all([
      sumPage('sales_shopify','total','&order_date=gte.'+mb.first+'&order_date=lt.'+mb.nextFirst),
      sumPage('sales_blinkit','total_sales',dateF),
      sumPage('sales_mt_office','total',dateF),
      sumPage('zoho_invoices','total',dateF),
      sumPage('zoho_credit_notes','total',dateF),
      sumPage('meta_ads_live','spend',dateF).catch(()=>0)
    ]);
    const b2b = b2bInv - b2bCn;
    const orders = await countDistinctOrders('sales_shopify','order_id','&order_date=gte.'+mb.first+'&order_date=lt.'+mb.nextFirst);
    return {store: shop+blink+mt+b2b, ads: meta, orders, shop, blink, mt, b2b};
  }

  // Shopify-only for a date range
  async function loadShopify(range){
    const total = await sumPage('sales_shopify','total','&order_date=gte.'+range.first+'&order_date=lt.'+range.nextFirst);
    const orders = await countDistinctOrders('sales_shopify','order_id','&order_date=gte.'+range.first+'&order_date=lt.'+range.nextFirst);
    return {store: total, orders};
  }

  function findOvRow(page, labelRe){
    const labels = Array.from(page.querySelectorAll('.ov-label'));
    for (const lab of labels) {
      if (labelRe.test((lab.textContent||'').trim())) {
        const card = lab.parentElement;
        return card;
      }
    }
    return null;
  }
  function setOvTile(card, value, delta1, delta2){
    if (!card) return;
    const v = card.querySelector('.ov-value');
    if (v && value !== undefined) v.textContent = value;
    // IMPORTANT: Do NOT setTextContent on the parent .ov-delta div because that destroys
    // the inner <span id="ovSalesPrev">...</span> element that dashboard's own code looks up by ID.
    // Instead find the inner span (e.g. ovSalesPrev) and replace only its text.
    const deltas = card.querySelectorAll('.ov-delta');
    function setDelta(deltaDiv, newText){
      if (!deltaDiv || newText === undefined) return;
      const span = deltaDiv.querySelector('span[id]');
      if (span) {
        // Replace just the span text — extract delta text (e.g. "+12.3%" after "Previous period ")
        const m = String(newText).match(/(?:previous\s+period|previous\s+year)\s+(.*)/i);
        span.textContent = m ? m[1] : String(newText);
      } else {
        // Fallback: use textContent only if no span exists
        deltaDiv.textContent = newText;
      }
    }
    setDelta(deltas[0], delta1);
    setDelta(deltas[1], delta2);
  }

  async function patchHomeOverview(){
    try {
      const page = document.getElementById('page-home');
      if (!page) return;
      const mb = monthBounds();
      const [cur, prev, prevYear] = await Promise.all([
        loadAllChannel(mb),
        loadAllChannel(prevMonthBounds(mb)),
        loadAllChannel(prevYearSameMonth(mb))
      ]);
      const roas = cur.ads>0 ? (cur.store/cur.ads) : 0;
      setOvTile(findOvRow(page, /TOTAL STORE SALES/i), rupee(cur.store),
        'Previous period '+pctDelta(cur.store, prev.store),
        'Previous year '+pctDelta(cur.store, prevYear.store));
      setOvTile(findOvRow(page, /TOTAL ADVERTISING COST/i), rupee(cur.ads),
        'Previous period '+pctDelta(cur.ads, prev.ads),
        'Previous year '+pctDelta(cur.ads, prevYear.ads));
      setOvTile(findOvRow(page, /^ORDERS$/i), String(cur.orders),
        'Previous period '+pctDelta(cur.orders, prev.orders),
        'Previous year '+pctDelta(cur.orders, prevYear.orders));
      setOvTile(findOvRow(page, /BLENDED ROAS/i), roas>0 ? roas.toFixed(2)+'x' : '-', 'Target: 3x+', '');
    } catch(e){ console.error('[sp'+VERSION+'] home overview err', e); }
  }

  async function patchShopifyOverview(){
    try {
      const page = document.getElementById('page-shopify');
      if (!page) return;
      const mb = monthBounds();
      const [cur, prev, prevYear] = await Promise.all([
        loadShopify(mb),
        loadShopify(prevMonthBounds(mb)),
        loadShopify(prevYearSameMonth(mb))
      ]);
      setOvTile(findOvRow(page, /TOTAL STORE SALES/i), rupee(cur.store),
        'Previous period '+pctDelta(cur.store, prev.store),
        'Previous year '+pctDelta(cur.store, prevYear.store));
      setOvTile(findOvRow(page, /^ORDERS$/i), String(cur.orders),
        'Previous period '+pctDelta(cur.orders, prev.orders),
        'Previous year '+pctDelta(cur.orders, prevYear.orders));
      // Ads + ROAS stay as dashboard-level since Shopify ads data isn't separated
      const adsCard = findOvRow(page, /TOTAL ADVERTISING COST/i);
      if (adsCard) {
        const v = adsCard.querySelector('.ov-value');
        if (v && !/₹/.test(v.textContent)) v.textContent = '₹0';
      }
    } catch(e){ console.error('[sp'+VERSION+'] shopify overview err', e); }
  }

  function setKPI(labelText, value, sub){
    document.querySelectorAll('.kpi .label').forEach(l => {
      if ((l.textContent||'').trim()===labelText) {
        const par = l.parentElement; if (!par) return;
        const v = par.querySelector('.value'); const s = par.querySelector('.sub');
        if (v && value!==undefined) v.textContent = value;
        if (s && sub!==undefined) s.textContent = sub;
      }
    });
  }

  async function patchToday(){
    try {
      const today = istDate();
      const [shop, blink, mt, b2b, att, chk] = await Promise.all([
        sbGet('sales_shopify?select=order_id,units,total&order_date=eq.'+today),
        sbGet('sales_blinkit?select=units,total_sales&date=eq.'+today),
        sbGet('sales_mt_office?select=units,total&date=eq.'+today),
        sbGet('zoho_invoices?select=total&date=eq.'+today),
        sbGet('attendance_log?select=employee&date=eq.'+today),
        sbGet('promoter_checkins?select=promoter&date=eq.'+today)
      ]);
      const uShop = shop.reduce((s,r)=>s+parseFloat(r.units||0),0);
      const uBlink = blink.reduce((s,r)=>s+parseFloat(r.units||0),0);
      const uMt = mt.reduce((s,r)=>s+parseFloat(r.units||0),0);
      const unitsTotal = uShop+uBlink+uMt;
      const rShop = shop.reduce((s,r)=>s+parseFloat(r.total||0),0);
      const rBlink = blink.reduce((s,r)=>s+parseFloat(r.total_sales||0),0);
      const rMt = mt.reduce((s,r)=>s+parseFloat(r.total||0),0);
      const rB2b = b2b.reduce((s,r)=>s+parseFloat(r.total||0),0);
      const revTotal = rShop+rBlink+rMt+rB2b;
      const attSet = new Set(att.filter(r=>!BLACKLIST.includes(r.employee)).map(x=>x.employee));
      const chkSet = new Set(chk.filter(r=>!BLACKLIST.includes(r.promoter)).map(x=>x.promoter));
      const unitsSub = [uShop&&(uShop+' Shopify'), uBlink&&(uBlink+' Blinkit'), uMt&&(uMt+' MT')].filter(Boolean).join(' . ') || 'No sales entered today';
      const revSub = [rShop&&(rupee(rShop)+' Shopify'), rBlink&&(rupee(rBlink)+' Blinkit'), rMt&&(rupee(rMt)+' MT'), rB2b&&(rupee(rB2b)+' B2B')].filter(Boolean).join(' . ') || 'No channel activity today';
      setKPI('Check-ins today', String(chkSet.size), chkSet.size>0 ? chkSet.size+' promoters' : '0 promoters . nobody yet');
      setKPI('Units sold today', unitsTotal>0 ? String(unitsTotal) : '0', unitsSub);
      setKPI('Revenue today', rupee(revTotal), revSub);
      setKPI('Attendance today', String(attSet.size), attSet.size>0 ? attSet.size+' checked in' : 'No one checked in yet');
    } catch(e){ console.error('[sp'+VERSION+'] today err', e); }
  }

  async function patchShopifyPanel(){
    try {
      const page = document.getElementById('page-shopify');
      if (!page || !page.classList.contains('active')) return;
      const panel = page.querySelector('.ch-ps-panel');
      if (!panel) return;
      const currentFy = panel.dataset.sp17Fy || 'FY27';
      if (panel.dataset.sp17Rendered === currentFy) return;
      const fb = fyBounds(currentFy);

      const rows = await pagedAll('sales_shopify', 'order_date,order_id,total', '&order_date=gte.'+fb.first+'&order_date=lt.'+fb.nextFirst);
      let total = 0;
      const orderSet = new Set();
      const byMonth = {};
      rows.forEach(r => {
        const t = parseFloat(r.total||0);
        total += t;
        orderSet.add(r.order_id);
        const ym = (r.order_date||'').slice(0,7);
        if (!byMonth[ym]) byMonth[ym] = {total:0, orders: new Set()};
        byMonth[ym].total += t;
        byMonth[ym].orders.add(r.order_id);
      });

      const months = Object.keys(byMonth).sort();
      const years = ['FY27','FY26','FY25'];
      let html = '';
      html += '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">';
      html += '<div><div style="font-size:16px;font-weight:700;color:#0f172a;">🛍️ Shopify D2C · Direct sales</div>';
      html += '<div style="font-size:11px;color:#64748b;margin-top:2px;">'+currentFy+' · '+fb.first+' → '+new Date(new Date(fb.nextFirst).getTime()-86400000).toISOString().slice(0,10)+'</div></div>';
      html += '<div class="ch-fy-toggle" style="display:flex;gap:4px;">';
      years.forEach(y => {
        const active = y===currentFy;
        html += '<button class="ch-fy-btn'+(active?' active':'')+'" data-fy="'+y+'" style="padding:4px 10px;border-radius:6px;border:1px solid '+(active?'#0f172a':'#cbd5e1')+';background:'+(active?'#0f172a':'#fff')+';color:'+(active?'#fff':'#334155')+';font-size:12px;font-weight:600;cursor:pointer;">'+y+'</button>';
      });
      html += '</div></div>';
      html += '<div style="background:#eff6ff;border-left:4px solid #3b82f6;padding:12px 16px;border-radius:6px;margin-top:12px;">';
      html += '<div style="font-size:11px;font-weight:700;letter-spacing:0.05em;color:#1e40af;">🟦 DIRECT SALES</div>';
      html += '<div style="font-size:28px;font-weight:700;color:#1e3a8a;margin-top:4px;">'+rupee(total)+'</div>';
      html += '<div style="font-size:12px;color:#64748b;margin-top:2px;">Curio → end consumer (website orders — invoiced and delivered directly) · '+orderSet.size+' orders</div>';
      html += '</div>';
      html += '<div style="margin-top:16px;font-weight:600;color:#1e40af;">🟦 Direct · month-wise</div>';
      if (months.length === 0) {
        html += '<div style="margin-top:6px;color:#64748b;">No data yet</div>';
      } else {
        html += '<table style="width:100%;border-collapse:collapse;margin-top:6px;font-size:13px;">';
        html += '<thead><tr><th style="text-align:left;padding:4px 6px;border-bottom:1px solid #e5e7eb;">Month</th><th style="text-align:right;padding:4px 6px;border-bottom:1px solid #e5e7eb;">Orders</th><th style="text-align:right;padding:4px 6px;border-bottom:1px solid #e5e7eb;">Revenue</th></tr></thead><tbody>';
        months.forEach(ym => {
          const [y,m] = ym.split('-');
          const mt = byMonth[ym];
          html += '<tr><td style="padding:4px 6px;border-bottom:1px solid #f1f5f9;">'+monthNameShort(parseInt(m,10))+' '+y.slice(2)+'</td><td style="text-align:right;padding:4px 6px;border-bottom:1px solid #f1f5f9;">'+mt.orders.size+'</td><td style="text-align:right;padding:4px 6px;border-bottom:1px solid #f1f5f9;">'+rupee(mt.total)+'</td></tr>';
        });
        html += '<tr style="font-weight:700;"><td style="padding:6px;">Total</td><td style="text-align:right;padding:6px;">'+orderSet.size+'</td><td style="text-align:right;padding:6px;">'+rupee(total)+'</td></tr></tbody></table>';
      }
      panel.style.background = '#ffffff';
      panel.style.padding = '20px 24px';
      panel.style.borderRadius = '12px';
      panel.style.border = '1px solid #e2e8f0';
      panel.style.marginBottom = '16px';
      panel.style.boxSizing = 'border-box';
      panel.innerHTML = html;
      panel.dataset.sp17Fy = currentFy;
      panel.dataset.sp17Rendered = currentFy;

      panel.querySelectorAll('.ch-fy-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const newFy = btn.dataset.fy;
          panel.dataset.sp17Fy = newFy;
          panel.dataset.sp17Rendered = '';
          setTimeout(()=>{ patchShopifyPanel(); }, 100);
        });
      });
    } catch(e){ console.error('[sp'+VERSION+'] shopify panel err', e); }
  }

  function hdrIdx(hdrs, re){ for (let i=0;i<hdrs.length;i++){ if (re.test(hdrs[i])) return i; } return -1; }

  async function patchScorecard(){
    try {
      const mb = monthBounds();
      const tables = document.querySelectorAll('table');
      for (const tbl of tables) {
        const hdrRow = tbl.querySelector('thead tr') || tbl.querySelector('tr');
        if (!hdrRow) continue;
        const hdrs = Array.from(hdrRow.children).map(c => (c.textContent||'').trim());
        if (!hdrs.some(h => /Promoter|Employee/i.test(h))) continue;
        const iName = hdrIdx(hdrs, /Promoter|Employee/i);
        const iDays = hdrIdx(hdrs, /Days.?Active/i);
        const iAM = hdrIdx(hdrs, /^AM$/i);
        const iPM = hdrIdx(hdrs, /^PM$/i);
        const iLast = hdrIdx(hdrs, /Last.?active/i);
        const iMiss = hdrIdx(hdrs, /Missed/i);
        if (iName<0 || (iDays<0 && iAM<0 && iLast<0)) continue;
        const rows = tbl.querySelectorAll('tbody tr, tr');
        for (const row of rows) {
          const cells = Array.from(row.children);
          if (cells.length<hdrs.length) continue;
          const name = (cells[iName]?.textContent||'').trim();
          if (!name || BLACKLIST.includes(name)) continue;
          const checks = await sbGet('promoter_checkins?select=date,shift&promoter=eq.'+encodeURIComponent(name)+'&date=gte.'+mb.first+'&date=lt.'+mb.nextFirst+'&limit=1000');
          const amDays = new Set(), pmDays = new Set(), allDays = new Set();
          let lastDate = null;
          checks.forEach(c => {
            allDays.add(c.date);
            if (/AM/i.test(c.shift||'')) amDays.add(c.date);
            else if (/PM/i.test(c.shift||'')) pmDays.add(c.date);
            if (!lastDate || c.date>lastDate) lastDate = c.date;
          });
          if (iDays>=0) cells[iDays].textContent = allDays.size;
          if (iAM>=0) cells[iAM].textContent = amDays.size;
          if (iPM>=0) cells[iPM].textContent = pmDays.size;
          if (iLast>=0) cells[iLast].textContent = lastDate || '-';
          if (iMiss>=0) {
            const expected = Math.floor((Date.now()-new Date(mb.first).getTime())/86400000)+1;
            cells[iMiss].textContent = Math.max(0, expected-allDays.size);
          }
        }
        break;
      }
    } catch(e){ console.error('[sp'+VERSION+'] scorecard err', e); }
  }

  async function patchHomeSalesPSS(){
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let headerNode = null, n;
      while (n = walker.nextNode()) { if (n.textContent.includes('Primary + Secondary')) { headerNode = n; break; } }
      if (!headerNode) return;
      const card = headerNode.parentElement && headerNode.parentElement.closest('.card');
      if (!card) return;
      // No early-return guard — dashboard app may re-render and overwrite, so always re-check
      const fyBtn = card.querySelector('.sf-btn.active');
      const fyLabel = (fyBtn && fyBtn.textContent.trim()) || 'FY27';
      const fy = fyBounds(fyLabel);

      const zoho = await pagedAll('zoho_invoices', 'customer_name,total', '&date=gte.'+fy.first+'&date=lt.'+fy.nextFirst);
      const cnotes = await pagedAll('zoho_credit_notes', 'customer_name,total', '&date=gte.'+fy.first+'&date=lt.'+fy.nextFirst);
      const shop = await pagedAll('sales_shopify', 'total', '&order_date=gte.'+fy.first+'&order_date=lt.'+fy.nextFirst);
      const zohoInvoiced = zoho.reduce((s,r)=>s+parseFloat(r.total||0),0);
      const zohoCancelled = cnotes.reduce((s,r)=>s+parseFloat(r.total||0),0);
      const zohoTotal = zohoInvoiced - zohoCancelled; // net
      const shopTotal = shop.reduce((s,r)=>s+parseFloat(r.total||0),0);
      const primaryTotal = zohoTotal + shopTotal;

      const divs = Array.from(card.querySelectorAll('div'));
      const pLabel = divs.find(d => /primary total/i.test(d.textContent.trim()) && d.children.length === 0);
      const wantedPrimary = (primaryTotal < 0 ? '-' : '') + rupee(Math.abs(primaryTotal));
      if (pLabel && pLabel.nextElementSibling && pLabel.nextElementSibling.textContent.trim() !== wantedPrimary) {
        pLabel.nextElementSibling.textContent = wantedPrimary;
      }
      // V31: show Cancelled line beneath Primary when non-zero
      if (pLabel && zohoCancelled > 0){
        let cRow = pLabel.parentElement.querySelector('[data-sp31-cancel]');
        if (!cRow){
          cRow = document.createElement('div');
          cRow.setAttribute('data-sp31-cancel','1');
          cRow.style.cssText = 'display:flex;justify-content:space-between;padding:4px 0;font-size:11px;color:#dc2626;margin-top:2px;';
          pLabel.parentElement.insertBefore(cRow, pLabel.nextElementSibling ? pLabel.nextElementSibling.nextSibling : null);
        }
        cRow.innerHTML = '<span style="opacity:0.7;">↳ Incl. invoice cancellations</span><span><strong>-'+rupee(zohoCancelled)+'</strong> <small style="color:#888;margin-left:6px;">gross '+rupee(zohoInvoiced + shopTotal)+'</small></span>';
      }

      const sLabel = divs.find(d => /secondary total/i.test(d.textContent.trim()) && d.children.length === 0);
      const secondaryText = (sLabel && sLabel.nextElementSibling) ? sLabel.nextElementSibling.textContent.trim() : '';
      function parseR(s){ const m = s.match(/([\d.,]+)\s*(Cr|L|K)?/); if (!m) return 0; const n = parseFloat(m[1].replace(/,/g,'')); if (m[2]==='Cr') return n*1e7; if (m[2]==='L') return n*1e5; if (m[2]==='K') return n*1000; return n; }
      const secondaryTotal = parseR(secondaryText);
      const buffer = primaryTotal - secondaryTotal;

      const bLabel = divs.find(d => /buffer/i.test(d.textContent) && d.children.length === 0);
      if (bLabel && bLabel.nextElementSibling) bLabel.nextElementSibling.textContent = (buffer >= 0 ? '+' : '-') + rupee(Math.abs(buffer)).replace(/^₹/, '₹');

      const empty = card.querySelector('.sf-empty');
      if (empty) {
        // V33: MT bucket now uses full mt_customers list (all 5 chains), not just Marche
        const mtCustRows = await sbGet('mt_customers?select=customer_name');
        const mtNames = new Set((mtCustRows||[]).map(x => String(x.customer_name).toUpperCase()));
        const mtInv = zoho.filter(r => mtNames.has(String(r.customer_name||'').toUpperCase())).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const mtCn = cnotes.filter(r => mtNames.has(String(r.customer_name||'').toUpperCase())).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const mt = mtInv - mtCn;
        const blinkitInv = zoho.filter(r => /BLINK COMMERCE/i.test(r.customer_name||'')).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const blinkitCn = cnotes.filter(r => /BLINK COMMERCE/i.test(r.customer_name||'')).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const blinkit = blinkitInv - blinkitCn;
        const other = zohoTotal - mt - blinkit;
        const buckets = [['B2B — Blinkit', blinkit], ['B2B — Direct (Suyash, DRL, etc)', other], ['MT Chains (all '+mtNames.size+')', mt], ['Shopify D2C', shopTotal]].filter(b => b[1] !== 0).sort((a,b)=>Math.abs(b[1])-Math.abs(a[1]));
        const tot = buckets.reduce((s,b)=>s+b[1],0);
        empty.innerHTML = buckets.map(b => {
          const pct = tot > 0 ? Math.round(b[1]/tot*100) : 0;
          return '<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #eee"><span>'+b[0]+'</span><span><strong>'+rupee(b[1])+'</strong> <small style="color:#888;margin-left:8px">'+pct+'%</small></span></div>';
        }).join('');
        empty.className = '';
      }

      // (no flag set — re-patch on every mutation is fine, data fetch is cheap)

      card.querySelectorAll('.sf-btn').forEach(btn => {
        if (btn.dataset.sp18Bound) return;
        btn.dataset.sp18Bound = '1';
        btn.addEventListener('click', () => { setTimeout(()=>{ card.dataset.sp18Rendered = ''; patchHomeSalesPSS(); }, 150); });
      });
    } catch(e){ console.error('[sp'+VERSION+'] home sales pss err', e); }
  }

  // --- V21: patch B2B top tile on home page using stable DOM IDs ---
  async function patchHomeTopTiles(){
    try {
      const b2bToday = document.getElementById('ss-b2b-today');
      const b2bMtd = document.getElementById('ss-b2b-mtd');
      const b2bYtd = document.getElementById('ss-b2b-ytd');
      if (!b2bToday) return; // page not rendered yet
      const mb = monthBounds();
      const fy = fyBounds('FY27');
      const today = istDate();
      const [bT, bM, bY] = await Promise.all([
        sumPage('sales_b2b','total','&date=eq.'+today),
        sumPage('sales_b2b','total','&date=gte.'+mb.first+'&date=lt.'+mb.nextFirst),
        sumPage('sales_b2b','total','&date=gte.'+fy.first+'&date=lt.'+fy.nextFirst)
      ]);
      b2bToday.textContent = bT>0 ? rupee(bT) : '₹0';
      if (b2bMtd) b2bMtd.textContent = rupee(bM);
      if (b2bYtd) b2bYtd.textContent = rupee(bY);
    } catch(e){ console.error('[sp'+VERSION+'] home tiles err', e); }
  }

  // --- V24: hide the Legacy static inventory view on the Inventory page ---
  function patchInventoryHideLegacy(){
    try {
      const page = document.getElementById('page-inventory');
      if (!page) return;
      if (page.dataset.sp24Hidden === '1') return; // already done
      // Walk direct children of page-inventory; find the HR.gold-rule separator; hide it + everything after
      const kids = Array.from(page.children);
      let found = false;
      for (const el of kids) {
        if (found) { el.style.display = 'none'; continue; }
        if (el.tagName === 'HR' && (el.classList.contains('gold-rule') || /gold-rule/.test(el.className||''))) {
          el.style.display = 'none';
          found = true;
        }
      }
      // Fallback: if no gold-rule found, use the eyebrow "Legacy stock view" as anchor
      if (!found) {
        for (const el of kids) {
          const t = (el.textContent||'').trim();
          if (/Legacy stock view/.test(t)) {
            let cur = el;
            while (cur) { cur.style.display = 'none'; cur = cur.nextElementSibling; }
            found = true; break;
          }
        }
      }
      if (found) {
        page.dataset.sp24Hidden = '1';
        console.log('[spV24] Legacy inventory view hidden');
      }
    } catch(e){ console.error('[spV24] hide legacy inventory err', e); }
  }

  // --- V25: rewrite Finished Goods Inventory numbers from LIVE Zoho (zoho_items) ---
  // Maps sheet product-name → Zoho SKU
  const FG_SKU_MAP = {
    'Almond Oil 100 ml': 'ALOIL-100',
    'Almond Oil 250 ml': 'SKH-OIL-002',
    'Walnut Oil 100 ml': 'SKH-OIL-005',
    'Walnut Oil 250 ml': 'SKH-OIL-006',
    'Apricot Oil 100 ml': 'SKH-OIL-003',
    'Apricot Oil 250 ml': 'SKH-OIL-004',
    'Mustard Oil 500 ml': 'SKH-OIL-007',
    'Kashmir Walnuts 500 g': 'SKU-DF-00001',
    'Ladakh Apricot 500 g': 'SKU-DF-00005',
    'Himalayan Badri Cow Ghee 500 ml': 'SKU-GHEE-001',
    'Kashmir Saffron 1 g': 'SKU-SF-001',
    'Kashmir Saffron 2 g': 'SKU-SF-002',
    'Kashmir Qahwa 200 g': 'SKU-TE-001',
    'Zafrani Kehwa 250 g': 'SKU-TE-002',
    'Himalayan Chamomile Tea 60 g': 'SKU-TE-003',
    'Mono Floral Borage Honey 500 g': 'SKU-HN-002',
    'Black Forest Honey 500 g': 'SKU-HN-003',
    'Sidr Honey 500 g': 'SKU-HN-004',
    'Kashmir Almonds 500 g': 'SKU-DF-00003',          // Kashmir Sweet Almond Kernels 500 g
    'Wild Multi Floral Honey 500 g': 'SKU-HN-001'     // Raw Wild Multifloral Honey 500 g
  };
  async function patchInventoryFromZoho(){
    try {
      const page = document.getElementById('page-inventory');
      if (!page) return;
      if (page.dataset.sp25Done === '1') return;
      // Fetch zoho_items for the mapped SKUs
      const wantSkus = Object.values(FG_SKU_MAP);
      const quoted = wantSkus.map(s => '"' + s + '"').join(',');
      const items = await sbGet('zoho_items?select=sku,name,stock_on_hand&sku=in.(' + encodeURIComponent(quoted) + ')');
      const bySku = {};
      items.forEach(i => { bySku[i.sku] = Number(i.stock_on_hand) || 0; });
      // Find the "Finished SKU · full list" table (header starts with SKU/Category/Semi/Ready/Total/MRP)
      const tables = Array.from(page.querySelectorAll('table'));
      let fullListTbl = null, catTbl = null;
      tables.forEach(t => {
        const hdrRow = t.querySelector('thead tr, tr:first-child');
        if (!hdrRow) return;
        const hdrs = Array.from(hdrRow.children).map(c => (c.textContent||'').trim().toLowerCase());
        if (hdrs.join('|').startsWith('sku|category|semi|ready|total|mrp')) fullListTbl = t;
        if (hdrs.join('|').startsWith('category|skus|semi-finished|ready|total units|value')) catTbl = t;
      });
      if (!fullListTbl) { console.log('[spV25] full list table not found'); return; }
      // Iterate rows, replace Semi/Ready/Total based on zoho stock
      const rows = fullListTbl.querySelectorAll('tbody tr');
      let totalUnits = 0, totalValue = 0;
      const catAgg = {}; // category → {skus:count, semi, ready, total, value}
      rows.forEach(row => {
        const cells = row.querySelectorAll('td');
        if (cells.length < 6) return;
        const skuName = (cells[0].textContent||'').trim();
        const category = (cells[1].textContent||'').trim();
        const mrpText = (cells[5].textContent||'').trim();
        const mrp = Number(mrpText.replace(/[^0-9.]/g,'')) || 0;
        const skuKey = skuName.replace(/[^a-z0-9 .]/gi,'').replace(/\s+/g,' ').trim();
        const zohoSku = FG_SKU_MAP[skuKey] || FG_SKU_MAP[skuName];
        let ready, total, semi;
        if (zohoSku && bySku[zohoSku] !== undefined) {
          ready = bySku[zohoSku];
          total = ready;
          semi = 0;
          cells[2].textContent = '—';   // em-dash — Zoho doesn't track semi
          cells[3].textContent = String(ready);
          cells[4].textContent = String(total);
          cells[4].style.fontWeight = 'bold';
          row.dataset.sp25 = 'zoho';
        } else {
          // Unmapped SKU (Kashmir Almonds / Wild Multi Floral Honey) — mark as "no Zoho match"
          cells[2].textContent = '—';
          cells[3].textContent = 'n/a';
          cells[4].textContent = 'n/a';
          cells[3].style.color = '#888';
          cells[4].style.color = '#888';
          row.dataset.sp25 = 'noZoho';
          return;
        }
        totalUnits += total;
        totalValue += total * mrp;
        if (!catAgg[category]) catAgg[category] = {skus:0, semi:0, ready:0, total:0, value:0};
        catAgg[category].skus++;
        catAgg[category].ready += ready;
        catAgg[category].total += total;
        catAgg[category].value += total * mrp;
      });
      // Rewrite category table rows
      if (catTbl) {
        const cRows = catTbl.querySelectorAll('tbody tr');
        cRows.forEach(row => {
          const cells = row.querySelectorAll('td');
          if (cells.length < 6) return;
          const cat = (cells[0].textContent||'').trim();
          if (cat === 'All categories' || cat.toLowerCase().includes('all')) {
            // Totals row
            cells[1].textContent = String(Object.values(catAgg).reduce((s,x)=>s+x.skus,0));
            cells[2].textContent = '—';
            cells[3].textContent = String(totalUnits);
            cells[4].textContent = String(totalUnits);
            cells[5].textContent = rupee(totalValue);
            return;
          }
          const agg = catAgg[cat];
          if (!agg) return;
          cells[1].textContent = String(agg.skus);
          cells[2].textContent = '—';
          cells[3].textContent = String(agg.ready);
          cells[4].textContent = String(agg.total);
          cells[5].textContent = rupee(agg.value);
        });
      }
      // Update the top-right ₹XX.XXL value if present
      const liveBlock = page.querySelector('.live-factory-block');
      if (liveBlock) {
        const tvEl = Array.from(liveBlock.querySelectorAll('*')).find(e => /Total inventory value/i.test(e.textContent||'') && e.children.length < 4);
        if (tvEl) {
          const valEl = tvEl.previousElementSibling || tvEl.parentElement?.querySelector('[class*="value"], h2, h3');
          if (valEl) valEl.textContent = rupee(totalValue);
        }
        // Also update "Finished SKUs: 20, ... units total"
        const kpis = liveBlock.querySelectorAll('.kpi, [class*="kpi"]');
        kpis.forEach(k => {
          const t = (k.textContent||'').trim();
          if (/Finished SKUs/i.test(t)) {
            const vEl = k.querySelector('.value, .kpi-value, strong, h3, h2') || k.children[1];
            if (vEl) vEl.textContent = String(Object.values(catAgg).reduce((s,x)=>s+x.skus,0));
            const sub = Array.from(k.querySelectorAll('*')).find(e => /units total/i.test(e.textContent||''));
            if (sub) sub.textContent = totalUnits.toLocaleString('en-IN') + ' units total (Zoho)';
          }
        });
        // Update "As of" timestamp
        const asOfEl = Array.from(liveBlock.querySelectorAll('*')).find(e => /As of|pulled live/i.test(e.textContent||'') && e.children.length < 3);
        if (asOfEl) {
          const now = new Date();
          const ist = new Date(now.getTime()+5.5*3600*1000);
          const d = ist.toUTCString().slice(5,16);
          asOfEl.textContent = 'As of ' + d + ' · live from Zoho (via Supabase)';
          asOfEl.style.color = '#15803d';
        }
      }
      page.dataset.sp25Done = '1';
      console.log('[spV25] Inventory rewritten from Zoho: ' + totalUnits + ' units / ' + rupee(totalValue));
    } catch(e){ console.error('[spV25] inventory zoho err', e); }
  }

  // --- V27: render Raw Materials + Packaging on Inventory page from LIVE Zoho ---
  async function patchInventoryRawAndPackaging(){
    try {
      const page = document.getElementById('page-inventory');
      if (!page) return;
      if (page.dataset.sp27Done === '1') return;
      // Fetch RM-* (raw materials) and PK-* (packaging) items from Supabase zoho_items
      const [rms, pks] = await Promise.all([
        sbGet('zoho_items?select=sku,name,stock_on_hand,unit&sku=like.RM-*&item_type=eq.inventory&status=eq.active&limit=100'),
        sbGet('zoho_items?select=sku,name,stock_on_hand,unit&sku=like.PK-*&item_type=eq.inventory&status=eq.active&limit=200')
      ]);
      const liveBlock = page.querySelector('.live-factory-block');
      if (!liveBlock) return;
      // Build the Raw Materials card
      function sortByStock(a,b){ return (Number(b.stock_on_hand)||0) - (Number(a.stock_on_hand)||0); }
      const rmSorted = (rms||[]).slice().sort(sortByStock);
      const rmTotal = rmSorted.length;
      const rmNonZero = rmSorted.filter(x => Number(x.stock_on_hand) > 0).length;
      const rmZero = rmTotal - rmNonZero;
      let rmHtml = '';
      rmHtml += '<div class="card" id="sp27-raw-card" style="margin-top:20px; padding:16px;">';
      rmHtml += '<div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">';
      rmHtml += '<div><div style="font-size:16px; font-weight:700; color:#0f172a;">🌾 Raw Materials (live from Zoho)</div>';
      rmHtml += '<div style="font-size:12px; color:#64748b; margin-top:2px;">' + rmTotal + ' items · ' + rmNonZero + ' in stock · ' + rmZero + ' at zero</div></div>';
      rmHtml += '<div style="font-size:11px; color:#15803d; background:#ecfdf5; padding:4px 10px; border-radius:12px;">Live</div></div>';
      rmHtml += '<table style="width:100%; border-collapse:collapse; font-size:13px;">';
      rmHtml += '<thead><tr style="background:#f8fafc;"><th style="text-align:left; padding:8px; border-bottom:1px solid #e5e7eb;">Item</th>';
      rmHtml += '<th style="text-align:left; padding:8px; border-bottom:1px solid #e5e7eb;">SKU</th>';
      rmHtml += '<th style="text-align:right; padding:8px; border-bottom:1px solid #e5e7eb;">Stock</th>';
      rmHtml += '<th style="text-align:left; padding:8px; border-bottom:1px solid #e5e7eb;">Unit</th></tr></thead><tbody>';
      rmSorted.forEach(x => {
        const stock = Number(x.stock_on_hand) || 0;
        const zero = stock === 0;
        rmHtml += '<tr' + (zero ? ' style="color:#dc2626; background:#fef2f2;"' : '') + '>';
        rmHtml += '<td style="padding:6px 8px; border-bottom:1px solid #f1f5f9;">' + (x.name||'') + '</td>';
        rmHtml += '<td style="padding:6px 8px; border-bottom:1px solid #f1f5f9; color:#64748b; font-family:monospace; font-size:11px;">' + (x.sku||'') + '</td>';
        rmHtml += '<td style="padding:6px 8px; border-bottom:1px solid #f1f5f9; text-align:right; font-weight:600;">' + (zero ? '0' : stock.toLocaleString('en-IN')) + '</td>';
        rmHtml += '<td style="padding:6px 8px; border-bottom:1px solid #f1f5f9; color:#64748b;">' + (x.unit||'') + '</td></tr>';
      });
      rmHtml += '</tbody></table></div>';
      // Build Packaging card, grouped by type
      const pkGroups = {
        'Bottles & Jars': [],
        'Labels': [],
        'Boxes': [],
        'Caps': [],
        'Vials': [],
        'Seals': [],
        'Other': []
      };
      (pks||[]).forEach(p => {
        const n = (p.name||'').toLowerCase(), s = (p.sku||'').toUpperCase();
        if (/bottle|jar/i.test(n) || /BOTTLE|JAR/.test(s)) pkGroups['Bottles & Jars'].push(p);
        else if (/label/i.test(n) || /LBL/.test(s)) pkGroups['Labels'].push(p);
        else if (/^box|,\s*box|box,/i.test(n) || /PK-BOX/.test(s)) pkGroups['Boxes'].push(p);
        else if (/cap/i.test(n) || /-CAP/.test(s)) pkGroups['Caps'].push(p);
        else if (/vial/i.test(n) || /-VIAL/.test(s)) pkGroups['Vials'].push(p);
        else if (/seal/i.test(n) || /-SEAL/.test(s)) pkGroups['Seals'].push(p);
        else pkGroups['Other'].push(p);
      });
      const pkTotal = (pks||[]).length;
      const pkNonZero = (pks||[]).filter(x => Number(x.stock_on_hand) > 0).length;
      let pkHtml = '';
      pkHtml += '<div class="card" id="sp27-pk-card" style="margin-top:20px; padding:16px;">';
      pkHtml += '<div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">';
      pkHtml += '<div><div style="font-size:16px; font-weight:700; color:#0f172a;">📦 Packaging (live from Zoho)</div>';
      pkHtml += '<div style="font-size:12px; color:#64748b; margin-top:2px;">' + pkTotal + ' items · ' + pkNonZero + ' in stock · ' + (pkTotal-pkNonZero) + ' at zero</div></div>';
      pkHtml += '<div style="font-size:11px; color:#15803d; background:#ecfdf5; padding:4px 10px; border-radius:12px;">Live</div></div>';
      Object.keys(pkGroups).forEach(groupName => {
        const items = pkGroups[groupName].slice().sort(sortByStock);
        if (!items.length) return;
        const grpNonZero = items.filter(x => Number(x.stock_on_hand) > 0).length;
        pkHtml += '<details style="margin-bottom:8px;"><summary style="cursor:pointer; padding:6px 0; font-weight:600; color:#334155;">' + groupName + ' <span style="color:#64748b; font-weight:400; font-size:12px;">(' + items.length + ' items · ' + grpNonZero + ' in stock)</span></summary>';
        pkHtml += '<table style="width:100%; border-collapse:collapse; font-size:12px; margin-top:4px; margin-left:12px;">';
        pkHtml += '<thead><tr style="background:#f8fafc;"><th style="text-align:left; padding:6px;">Item</th><th style="text-align:left; padding:6px;">SKU</th><th style="text-align:right; padding:6px;">Stock</th></tr></thead><tbody>';
        items.forEach(x => {
          const stock = Number(x.stock_on_hand) || 0;
          const zero = stock === 0;
          pkHtml += '<tr' + (zero ? ' style="color:#dc2626;"' : '') + '>';
          pkHtml += '<td style="padding:4px 6px; border-bottom:1px solid #f1f5f9;">' + (x.name||'') + '</td>';
          pkHtml += '<td style="padding:4px 6px; border-bottom:1px solid #f1f5f9; color:#64748b; font-family:monospace; font-size:10px;">' + (x.sku||'') + '</td>';
          pkHtml += '<td style="padding:4px 6px; border-bottom:1px solid #f1f5f9; text-align:right; font-weight:600;">' + (zero ? '0' : stock.toLocaleString('en-IN')) + '</td></tr>';
        });
        pkHtml += '</tbody></table></details>';
      });
      pkHtml += '</div>';
      // Remove any existing v27 cards (idempotent)
      const old = document.getElementById('sp27-raw-card');
      if (old) old.remove();
      const oldPk = document.getElementById('sp27-pk-card');
      if (oldPk) oldPk.remove();
      // Insert after the live-factory-block
      const container = document.createElement('div');
      container.id = 'sp27-container';
      container.innerHTML = rmHtml + pkHtml;
      // Remove any existing container
      const oldContainer = document.getElementById('sp27-container');
      if (oldContainer) oldContainer.remove();
      liveBlock.parentElement.insertBefore(container, liveBlock.nextSibling);
      page.dataset.sp27Done = '1';
      console.log('[spV27] Raw Materials + Packaging cards rendered from Zoho: RM=' + rmTotal + ' PK=' + pkTotal);
    } catch(e){ console.error('[spV27] raw/packaging err', e); }
  }




  // --- V22: patch 'Sales by channel' table rows (MT + B2B) ---
  async function patchSalesByChannel(){
    try {
      // Find the Sales by channel table by header pattern
      const tables = Array.from(document.querySelectorAll('table'));
      let tbl = null;
      for (const t of tables) {
        const txt = (t.textContent||'');
        if (/MT/.test(txt) && /B2B/.test(txt) && /Shopify/.test(txt) && /Blinkit/.test(txt) && /This month/i.test(txt) && !/Profit/i.test(txt)) { tbl = t; break; }
      }
      if (!tbl) return;
      const rows = Array.from(tbl.querySelectorAll('tbody tr, tr'));
      const mb = monthBounds();
      const pmb = prevMonthBounds(mb);
      const today = istDate();
      const daysIn = Math.min((new Date(today).getUTCDate()), 31);

      function findRow(labelRe){
        for (const r of rows) {
          const first = (r.children[0] && r.children[0].textContent||'').trim();
          if (labelRe.test(first)) return r;
        }
        return null;
      }
      function setCell(row, colIdx, val){ if (!row || !row.children[colIdx]) return; row.children[colIdx].textContent = val; }
      function fmt(n){ return n>0 ? rupee(n) : '—'; }

      // --- MT row: sales_mt_office + zoho_invoices JOIN mt_customers ---
      async function mtRange(range){
        const dF = '&date=gte.'+range.first+'&date=lt.'+range.nextFirst;
        const [promoter, zoho, cnotes, mtCust] = await Promise.all([
          sumPage('sales_mt_office','total',dF),
          pagedAll('zoho_invoices','customer_name,total',dF),
          pagedAll('zoho_credit_notes','customer_name,total',dF),
          sbGet('mt_customers?select=customer_name')
        ]);
        const names = new Set((mtCust||[]).map(x=>String(x.customer_name).toUpperCase()));
        const zMt = (zoho||[]).filter(r=>names.has(String(r.customer_name||'').toUpperCase())).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const zMtCn = (cnotes||[]).filter(r=>names.has(String(r.customer_name||'').toUpperCase())).reduce((s,r)=>s+parseFloat(r.total||0),0);
        return promoter + (zMt - zMtCn);
      }
      async function mtEq(date){
        const [promoter, zoho, cnotes, mtCust] = await Promise.all([
          sbGet('sales_mt_office?select=total&date=eq.'+date),
          sbGet('zoho_invoices?select=customer_name,total&date=eq.'+date),
          sbGet('zoho_credit_notes?select=customer_name,total&date=eq.'+date),
          sbGet('mt_customers?select=customer_name')
        ]);
        const names = new Set((mtCust||[]).map(x=>String(x.customer_name).toUpperCase()));
        const pT = (promoter||[]).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const zT = (zoho||[]).filter(r=>names.has(String(r.customer_name||'').toUpperCase())).reduce((s,r)=>s+parseFloat(r.total||0),0);
        const zCnT = (cnotes||[]).filter(r=>names.has(String(r.customer_name||'').toUpperCase())).reduce((s,r)=>s+parseFloat(r.total||0),0);
        return pT + (zT - zCnT);
      }

      // --- B2B row: sales_b2b view ---
      async function b2bRange(range){
        return await sumPage('sales_b2b','total','&date=gte.'+range.first+'&date=lt.'+range.nextFirst);
      }
      async function b2bEq(date){
        return await sumPage('sales_b2b','total','&date=eq.'+date);
      }

      const [mtToday, mtMtd, mtLast, b2bToday2, b2bMtd2, b2bLast] = await Promise.all([
        mtEq(today), mtRange(mb), mtRange(pmb),
        b2bEq(today), b2bRange(mb), b2bRange(pmb)
      ]);

      // Columns: 0=Channel, 1=Today, 2=MTD, 3=Daily avg, 4=Last month, 5=sparkline
      const mtRow = findRow(/MT$/);
      if (mtRow) {
        setCell(mtRow, 1, fmt(mtToday));
        setCell(mtRow, 2, fmt(mtMtd));
        setCell(mtRow, 3, fmt(mtMtd / daysIn));
        setCell(mtRow, 4, fmt(mtLast));
      }
      const b2bRow = findRow(/B2B$/);
      if (b2bRow) {
        setCell(b2bRow, 1, fmt(b2bToday2));
        setCell(b2bRow, 2, fmt(b2bMtd2));
        setCell(b2bRow, 3, fmt(b2bMtd2 / daysIn));
        setCell(b2bRow, 4, fmt(b2bLast));
      }

      // Update the Total row to account for our changes
      // Grab all channel MTDs by text parse
      function parseR(s){ if(!s)return 0; const m=String(s).match(/([\d.,]+)\s*(Cr|L|K)?/i); if(!m)return 0; const n=parseFloat(m[1].replace(/,/g,'')); if(/cr/i.test(m[2]||''))return n*1e7; if(/l/i.test(m[2]||''))return n*1e5; if(/k/i.test(m[2]||''))return n*1e3; return n; }
      const shopRow = findRow(/Shopify$/);
      const blnkRow = findRow(/Blinkit$/);
      const amzRow = findRow(/Amazon$/);
      function rowVal(row, idx){ return row ? parseR(row.children[idx]?.textContent) : 0; }
      const totToday = rowVal(shopRow,1)+rowVal(blnkRow,1)+rowVal(amzRow,1)+mtToday+b2bToday2;
      const totMtd = rowVal(shopRow,2)+rowVal(blnkRow,2)+rowVal(amzRow,2)+mtMtd+b2bMtd2;
      const totAvg = rowVal(shopRow,3)+rowVal(blnkRow,3)+rowVal(amzRow,3)+(mtMtd/daysIn)+(b2bMtd2/daysIn);
      const totLast = rowVal(shopRow,4)+rowVal(blnkRow,4)+rowVal(amzRow,4)+mtLast+b2bLast;
      const totToEl = document.getElementById('cbTotToday'); if (totToEl) totToEl.textContent = totToday>0 ? rupee(totToday) : '—';
      const totMtdEl = document.getElementById('cbTotMonth'); if (totMtdEl) totMtdEl.textContent = totMtd>0 ? rupee(totMtd) : '—';
      const totAvgEl = document.getElementById('cbTotAvg'); if (totAvgEl) totAvgEl.textContent = totAvg>0 ? rupee(totAvg) : '—';
      const totLastEl = document.getElementById('cbTotLast'); if (totLastEl) totLastEl.textContent = totLast>0 ? rupee(totLast) : '—';
    } catch(e){ console.error('[sp'+VERSION+'] sales by channel err', e); }
  }



  async function patchShopifyBrokenTiles(){
    try {
      const page = document.getElementById('page-shopify');
      if (!page) return;
      // Pull lifetime sales_shopify once (cheap — <1000 lines total)
      const rows = await pagedAll('sales_shopify', 'order_id,order_date,units,total');
      if (!rows || !rows.length) return;
      // Aggregate: unique orders per month + revenue + units
      const byMonth = {};
      const orderToDate = {};
      rows.forEach(r => {
        const m = String(r.order_date||'').slice(0,7);
        if (!m) return;
        if (!byMonth[m]) byMonth[m] = { orders: new Set(), revenue: 0, units: 0 };
        byMonth[m].orders.add(r.order_id);
        byMonth[m].revenue += parseFloat(r.total||0);
        byMonth[m].units += parseFloat(r.units||0);
        orderToDate[r.order_id] = r.order_date;
      });
      const months = Object.keys(byMonth).sort();
      const now = new Date();
      const ist = new Date(now.getTime()+5.5*3600*1000);
      const curYm = ist.toISOString().slice(0,7);
      // ---- KPI TILE 1: FY27 YTD (Apr current fy -> now) ----
      // Determine current FY: Apr-Mar. FYYY starts Apr of calendar year (YY-1 + 2000)
      const curY = ist.getUTCFullYear(), curM = ist.getUTCMonth()+1;
      const fyStartY = curM >= 4 ? curY : curY - 1;
      const fyLabel = 'FY' + String((fyStartY+1)).slice(2);
      const fyFirst = fyStartY + '-04-01';
      const fyMonths = months.filter(m => m >= fyStartY + '-04' && m <= curYm);
      let fyOrders = new Set(), fyRev = 0;
      fyMonths.forEach(m => { byMonth[m].orders.forEach(o => fyOrders.add(o)); fyRev += byMonth[m].revenue; });
      setText('shFY27Rev', rupee(fyRev));
      setText('shFY27Sub', fyOrders.size + ' orders · ' + fyMonths.length + ' months');
      // ---- KPI TILE 2: Last 3 months (rolling, excluding current) ----
      // Actually "last 3 months" = current + 2 prior = 3 total months rolling window ending now
      const l3 = [];
      for (let i=0; i<3; i++){
        const d = new Date(ist); d.setUTCMonth(d.getUTCMonth() - i);
        l3.push(d.toISOString().slice(0,7));
      }
      let l3Orders = new Set(), l3Rev = 0;
      l3.forEach(m => { if (byMonth[m]){ byMonth[m].orders.forEach(o => l3Orders.add(o)); l3Rev += byMonth[m].revenue; }});
      const l3Aov = l3Orders.size > 0 ? Math.round(l3Rev / l3Orders.size) : 0;
      setText('shL3MRev', rupee(l3Rev));
      setText('shL3MSub', l3Orders.size + ' orders · AOV ' + rupee(l3Aov));
      // ---- KPI TILE 3: Current month ----
      const cmRev = byMonth[curYm]?.revenue || 0;
      const cmOrders = byMonth[curYm]?.orders.size || 0;
      setText('shCurMRev', rupee(cmRev));
      setText('shCurMSub', curYm + ' · ' + cmOrders + ' orders');
      // ---- KPI TILE 4: Lifetime ----
      let ltOrders = new Set(), ltRev = 0;
      months.forEach(m => { byMonth[m].orders.forEach(o => ltOrders.add(o)); ltRev += byMonth[m].revenue; });
      setText('shLifetimeRev', rupee(ltRev));
      setText('shLifetimeSub', ltOrders.size + ' orders across ' + months.length + ' months');
      // ---- SECTION: Shopify monthly trend · last 12 months (tbody id=shopifyLiveTrend) ----
      const tbody = document.getElementById('shopifyLiveTrend');
      if (tbody){
        // Last 12 calendar months ending curYm, newest first
        const last12 = [];
        for (let i=0; i<12; i++){
          const d = new Date(ist); d.setUTCMonth(d.getUTCMonth() - i);
          last12.push(d.toISOString().slice(0,7));
        }
        let maxRev = 0;
        last12.forEach(m => { const r = byMonth[m]?.revenue || 0; if (r > maxRev) maxRev = r; });
        let html = '';
        last12.forEach(m => {
          const data = byMonth[m];
          const rev = data?.revenue || 0;
          const ord = data?.orders.size || 0;
          const aov = ord > 0 ? Math.round(rev / ord) : 0;
          const pct = maxRev > 0 ? (rev / maxRev * 100) : 0;
          const [y, mo] = m.split('-');
          const label = monthNameShort(parseInt(mo,10)) + ' ' + y;
          html += '<tr>';
          html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + label + '</td>';
          html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;text-align:left;">' + ord + '</td>';
          html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + rupee(rev) + '</td>';
          html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + rupee(aov) + '</td>';
          html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;"><div style="background:#dbeafe;height:12px;border-radius:3px;width:' + pct.toFixed(1) + '%;max-width:300px;"></div></td>';
          html += '</tr>';
        });
        tbody.innerHTML = html;
      }
      // ---- SECTION: Daily sales · Last 50 orders — rebuild from live Supabase ----
      // Find the card: has h3/h4 containing "Daily sales"
      const dsHeading = Array.from(page.querySelectorAll('h2,h3,h4')).find(h=>h.textContent.includes('Daily sales'));
      if (dsHeading){
        const card = dsHeading.closest('section, div[class*="card"], div[class*="section"]');
        if (card && !card.dataset.sp29){
          // Get last 50 orders by order_date, newest first; one row per order (sum lines)
          const byOrder = {};
          rows.forEach(r => {
            if (!byOrder[r.order_id]) byOrder[r.order_id] = { id: r.order_id, date: r.order_date, rev: 0 };
            byOrder[r.order_id].rev += parseFloat(r.total||0);
          });
          const orders = Object.values(byOrder).sort((a,b)=> (b.date||'').localeCompare(a.date||''));
          const last50 = orders.slice(0, 50);
          const byDate = {};
          last50.forEach(o => {
            if (!byDate[o.date]) byDate[o.date] = { orders: 0, revenue: 0 };
            byDate[o.date].orders++;
            byDate[o.date].revenue += o.rev;
          });
          const dates = Object.keys(byDate).sort().reverse();
          const totalOrders = last50.length;
          const totalRev = last50.reduce((s,o)=>s+o.rev, 0);
          const aov = totalOrders > 0 ? Math.round(totalRev / totalOrders) : 0;
          const firstDate = last50[last50.length-1]?.date || '';
          const lastDate = last50[0]?.date || '';
          const daysSince = lastDate ? Math.floor((Date.now() - new Date(lastDate).getTime()) / 86400000) : 0;
          const activeDays = Array.from(new Set(last50.filter(o => {
            const d = new Date(o.date); const cutoff = new Date(); cutoff.setDate(cutoff.getDate()-30);
            return d >= cutoff;
          }).map(o => o.date))).length;
          // Update the badge if present (the "Snapshot 14 Oct 2026" chip)
          const badge = card.querySelector('[class*="badge"], [class*="chip"], [class*="pill"]');
          if (badge && /Snapshot/i.test(badge.textContent)){
            badge.textContent = 'Live · ' + istDate();
          }
          // Update the four summary boxes if they exist
          const boxes = card.querySelectorAll('div[class*="kpi"], .box, [class*="metric"]');
          // Fallback: brute-force replace the known values
          const cardHtml = card.innerHTML;
          card.innerHTML = cardHtml
            .replace(/>\s*48\s*</, '>' + totalOrders + '<')
            .replace(/>\s*₹91,851\s*</, '>' + rupee(totalRev) + '<')
            .replace(/>\s*AOV ₹1,914\s*</, '>AOV ' + rupee(aov) + '<')
            .replace(/>\s*2026-06-29 → 2026-10-14\s*</, '>' + firstDate + ' → ' + lastDate + '<')
            .replace(/>\s*2026-10-14\s*</g, '>' + lastDate + '<')
            .replace(/>\s*33d ago\s*</, '>' + daysSince + 'd ago<')
            .replace(/>\s*0\s*<\/div>\s*<div[^>]*>\s*days with/, '>' + activeDays + '</div><div class="sub">days with');
          // Also rebuild the day-level table body
          const dailyTbody = card.querySelector('tbody');
          if (dailyTbody){
            let html = '';
            dates.forEach(d => {
              const row = byDate[d];
              const dAov = row.orders > 0 ? Math.round(row.revenue / row.orders) : 0;
              html += '<tr>';
              html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + d + '</td>';
              html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + row.orders + '</td>';
              html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + rupee(row.revenue) + '</td>';
              html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">' + rupee(dAov) + '</td>';
              html += '<td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;"><span style="background:#dcfce7;color:#166534;padding:2px 8px;border-radius:999px;font-size:11px;">' + row.orders + ' paid</span></td>';
              html += '</tr>';
            });
            dailyTbody.innerHTML = html;
          }
          card.dataset.sp29 = '1';
        }
      }
      // ---- SECTION: mp-kpis "Loading..." (Paid Ads -> Website Performance) ----
      const mp = document.getElementById('mp-kpis');
      if (mp && /Loading/i.test(mp.textContent)){
        // We have no Meta/Google spend data in Supabase for this page yet; show a tidy "not connected" state
        mp.innerHTML = '<div style="padding:12px 16px;color:#64748b;font-size:13px;">Meta &amp; Google ad data not yet synced into Supabase. The table below is empty until the next sync.</div>';
      }
    } catch(e){ console.error('[sp'+VERSION+'] shopify broken tiles err', e); }
  }

  function setText(id, val){ const el = document.getElementById(id); if (el) el.textContent = val; }

  // V32: Amazon KPI tile + Monthly Breakdown SALES column fallback to amazon_monthly
  async function patchAmazonBrokenTiles(){
    try {
      const rows = await pagedAll('amazon_monthly','month,days,ordered_product_sales,units,sessions,conversion_pct');
      if (!rows || !rows.length) return;
      // Build map keyed by YYYY-MM. month may be "2026-11" or "2026-11 (22d)" or "2026-08 (4d)"
      const byMonth = {};
      rows.forEach(r => {
        const m = String(r.month||'').slice(0,7);
        if (!m || !/^\d{4}-\d{2}$/.test(m)) return;
        // Keep the largest row per month (handles partial-month shadows)
        if (!byMonth[m] || parseFloat(r.ordered_product_sales||0) > parseFloat(byMonth[m].ordered_product_sales||0)) {
          byMonth[m] = r;
        }
      });
      const mb = monthBounds();
      const curYm = mb.ym;
      const mtdSales = parseFloat(byMonth[curYm]?.ordered_product_sales || 0);
      // FY27 YTD
      const fy = fyBounds('FY27');
      const fyStart = fy.first.slice(0,7);
      const fyEnd = fy.nextFirst.slice(0,7);
      let ytdSales = 0;
      Object.keys(byMonth).forEach(m => { if (m >= fyStart && m < fyEnd) ytdSales += parseFloat(byMonth[m].ordered_product_sales||0); });
      // -- Homepage Amazon KPI tile --
      setText('ss-amazon-mtd', mtdSales > 0 ? rupee(mtdSales) : '₹0');
      setText('ss-amazon-ytd', ytdSales > 0 ? rupee(ytdSales) : '₹0');
      // -- Amazon page Monthly Breakdown SALES column --
      const amzPage = document.getElementById('page-amazon');
      if (amzPage) {
        const mMap = {Jan:'01',Feb:'02',Mar:'03',Apr:'04',May:'05',Jun:'06',Jul:'07',Aug:'08',Sep:'09',Oct:'10',Nov:'11',Dec:'12'};
        const tables = Array.from(amzPage.querySelectorAll('table'));
        for (const tbl of tables) {
          const hdrs = Array.from(tbl.querySelectorAll('thead th, tr:first-child th')).map(th => th.innerText.trim().toLowerCase());
          // Only the "live monthly" table which has Sales col 2 and Ad spend col 4 — not the "matrix" historical one
          const isBreakdown = hdrs[0]==='month' && hdrs[1]==='sales' && hdrs.includes('ad spend');
          if (!isBreakdown) continue;
          const trs = tbl.querySelectorAll('tbody tr');
          trs.forEach(tr => {
            const cells = tr.querySelectorAll('td');
            if (cells.length < 3) return;
            const label = (cells[0].innerText||'').trim();
            let ym = null;
            if (/^\d{4}-\d{2}$/.test(label)) ym = label;
            else {
              const parts = label.split(/\s+/);
              if (parts.length === 2 && mMap[parts[0]]) ym = parts[1] + '-' + mMap[parts[0]];
            }
            if (ym && byMonth[ym]) {
              const sales = parseFloat(byMonth[ym].ordered_product_sales||0);
              if (sales > 0) cells[1].textContent = rupee(sales);
            }
          });
        }
      }
    } catch(e) { console.error('[sp'+VERSION+'] amazon broken tiles err', e); }
  }

  // V32: Blinkit Ads monthly table reads blinkit_ads_live (period_end month bucket)
  async function patchBlinkitAdsTable(){
    try {
      const page = document.getElementById('page-blinkit');
      if (!page) return;
      const ads = await pagedAll('blinkit_ads_live','period_start,period_end,budget_spent,impressions,atc,roas');
      if (!ads || !ads.length) return;
      const byMonth = {};
      ads.forEach(r => {
        const m = String(r.period_end||'').slice(0,7);
        if (!m) return;
        if (!byMonth[m]) byMonth[m] = {spent:0, imp:0, atc:0, weightedRoasNum:0};
        const bs = parseFloat(r.budget_spent||0);
        byMonth[m].spent += bs;
        byMonth[m].imp += parseFloat(r.impressions||0);
        byMonth[m].atc += parseFloat(r.atc||0);
        byMonth[m].weightedRoasNum += bs * parseFloat(r.roas||0);
      });
      function parseAmt(s){ if(!s)return 0; const m=String(s).match(/([\d.,]+)\s*(Cr|L|K)?/i); if(!m)return 0; const n=parseFloat(m[1].replace(/,/g,'')); if(/cr/i.test(m[2]||''))return n*1e7; if(/l/i.test(m[2]||''))return n*1e5; if(/k/i.test(m[2]||''))return n*1e3; return n; }
      const tables = Array.from(page.querySelectorAll('table'));
      for (const tbl of tables) {
        const hdrs = Array.from(tbl.querySelectorAll('thead th, tr:first-child th')).map(th => th.innerText.trim().toLowerCase());
        if (!(hdrs[0]==='month' && hdrs.includes('ad spend') && hdrs.includes('roas'))) continue;
        const cAdSpend = hdrs.indexOf('ad spend');
        const cAdSales = hdrs.indexOf('ad sales');
        const cOrganic = hdrs.indexOf('organic sales');
        const cRoas = hdrs.indexOf('roas');
        const cTacos = hdrs.indexOf('tacos');
        const trs = tbl.querySelectorAll('tbody tr');
        trs.forEach(tr => {
          const cells = tr.querySelectorAll('td');
          if (cells.length < 4) return;
          const label = (cells[0].innerText||'').trim();
          const ym = /^\d{4}-\d{2}$/.test(label) ? label : null;
          if (!ym || !byMonth[ym] || byMonth[ym].spent <= 0) return;
          const spent = byMonth[ym].spent;
          const wRoas = spent > 0 ? byMonth[ym].weightedRoasNum / spent : 0;
          const adSales = wRoas * spent;
          const totSalesN = parseAmt(cells[1].textContent);
          if (cAdSpend >= 0) cells[cAdSpend].textContent = rupee(spent);
          if (cAdSales >= 0 && adSales > 0) cells[cAdSales].textContent = rupee(adSales);
          if (cRoas >= 0 && wRoas > 0) cells[cRoas].textContent = wRoas.toFixed(2)+'x';
          if (cOrganic >= 0 && totSalesN > 0) cells[cOrganic].textContent = rupee(Math.max(0, totSalesN - adSales));
          if (cTacos >= 0 && totSalesN > 0) cells[cTacos].textContent = (spent/totSalesN*100).toFixed(1)+'%';
        });
        break;
      }
      // Update the "Ad spend not entered" / "No Blinkit ad spend logged" banner for current month
      const mb = monthBounds();
      const curBucket = byMonth[mb.ym];
      if (curBucket && curBucket.spent > 0) {
        const banners = Array.from(page.querySelectorAll('div,section,p,span')).filter(el => /No Blinkit ad spend logged/i.test(el.textContent||''));
        banners.forEach(b => {
          const el = b.children.length === 0 ? b : Array.from(b.querySelectorAll('*')).find(x=>x.children.length===0 && /No Blinkit ad spend/.test(x.textContent||'')) || b;
          if (el) el.textContent = 'Blinkit ad spend from blinkit_ads_live: ' + rupee(curBucket.spent) + ' · ' + Math.round(curBucket.imp).toLocaleString('en-IN') + ' impressions · ' + Math.round(curBucket.atc) + ' ATC (Oct 25 – Nov 23 window)';
        });
        // Also the "Ad spend: not entered" text near the current month card
        const notEnteredSpans = Array.from(page.querySelectorAll('*')).filter(el => el.children.length===0 && /Ad spend not entered/i.test(el.textContent||''));
        notEnteredSpans.forEach(sp => { sp.textContent = 'Ad spend ' + rupee(curBucket.spent); sp.style.color = ''; });
      }
    } catch(e) { console.error('[sp'+VERSION+'] blinkit ads err', e); }
  }

  // V33: Homepage Total Advertising Cost (Nov tile) = blinkit_ads_live + amazon_ads_live + meta_ads_live for current month
  // Cached + persistent via per-element MutationObserver so dashboard's own re-render can't overwrite.
  let __adCache = null;
  async function computeAdSpend(){
    const mb = monthBounds();
    const [bl, am, mt] = await Promise.all([
      pagedAll('blinkit_ads_live','period_end,budget_spent','&period_end=gte.'+mb.first+'&period_end=lt.'+mb.nextFirst),
      pagedAll('amazon_ads_live','period,cost'),
      pagedAll('meta_ads_live','date,spend','&date=gte.'+mb.first+'&date=lt.'+mb.nextFirst)
    ]);
    const blSpend = bl.reduce((s,r)=>s+parseFloat(r.budget_spent||0),0);
    const amSpend = am.filter(r=>String(r.period||'').startsWith(mb.ym)).reduce((s,r)=>s+parseFloat(r.cost||0),0);
    const mtSpend = mt.reduce((s,r)=>s+parseFloat(r.spend||0),0);
    return blSpend + amSpend + mtSpend;
  }
  function parseAmtLoose(s){ if(!s)return 0; const m=String(s).match(/([\d.,]+)\s*(Cr|L|K)?/i); if(!m)return 0; const n=parseFloat(m[1].replace(/,/g,'')); if(/cr/i.test(m[2]||''))return n*1e7; if(/l/i.test(m[2]||''))return n*1e5; if(/k/i.test(m[2]||''))return n*1e3; return n; }
  function enforceAdCost(){
    if (__adCache == null || __adCache <= 0) return;
    const el = document.getElementById('ovAdsVal');
    if (!el) return;
    const want = rupee(__adCache);
    if (el.textContent !== want) el.textContent = want;
    // Also enforce Blended ROAS
    const salesN = parseAmtLoose(document.getElementById('ovSalesVal')?.textContent || '');
    if (salesN > 0) {
      const roas = salesN / __adCache;
      const wantRoas = roas.toFixed(2)+'x';
      const roasEl = document.getElementById('ovRoasVal');
      if (roasEl && roasEl.textContent !== wantRoas) roasEl.textContent = wantRoas;
    }
  }
  async function patchHomeAdvertisingCost(){
    try {
      if (__adCache == null) {
        __adCache = await computeAdSpend();
        // Set up persistent observer on ovAdsVal and ovRoasVal
        const adEl = document.getElementById('ovAdsVal');
        if (adEl && !adEl.dataset.sp33Obs) {
          adEl.dataset.sp33Obs = '1';
          new MutationObserver(() => enforceAdCost()).observe(adEl, {characterData:true, childList:true, subtree:true});
        }
        const roasEl = document.getElementById('ovRoasVal');
        if (roasEl && !roasEl.dataset.sp33Obs) {
          roasEl.dataset.sp33Obs = '1';
          new MutationObserver(() => enforceAdCost()).observe(roasEl, {characterData:true, childList:true, subtree:true});
        }
        // Also re-compute every 2 min so Nov progression stays fresh
        setInterval(async ()=>{ __adCache = await computeAdSpend(); enforceAdCost(); }, 120000);
      }
      enforceAdCost();
    } catch(e) { console.error('[sp'+VERSION+'] home ad cost err', e); }
  }

  // V35: Monthly totals page — fix "Fri Jul" labels + populate Blinkit/B2B columns by customer bucket
  const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function fmtMonthYM(ym){
    // ym = 'YYYY-MM' => 'MMM YYYY' e.g. 'Nov 2026'
    const [y,m] = ym.split('-');
    return MONTH_NAMES[parseInt(m,10)-1] + " '" + y.slice(2);
  }
  async function patchMonthlyTotalsPage(){
    try {
      const pg = document.getElementById('page-monthly');
      if (!pg) return;
      const tables = pg.querySelectorAll('table.matrix');
      if (!tables || tables.length === 0) return;
      const t0 = tables[0]; // Primary
      const tbody0 = t0.querySelector('tbody');
      if (!tbody0 || tbody0.dataset.sp35Done === '1') return;
      // Fetch data
      const [inv, cn, mtCust, b2bCust] = await Promise.all([
        pagedAll('zoho_invoices','date,customer_name,total'),
        pagedAll('zoho_credit_notes','date,customer_name,total'),
        sbGet('mt_customers?select=customer_name'),
        sbGet('b2b_customers?select=customer_name,active')
      ]);
      const mtSet = new Set((mtCust||[]).map(x => String(x.customer_name||'').toUpperCase().trim()));
      const b2bSet = new Set((b2bCust||[]).filter(x=>x.active!==false).map(x => String(x.customer_name||'').toUpperCase().trim()));
      const BLINK_NAME = 'BLINK COMMERCE PRIVATE LIMITED (MH)';
      function bucket(name){
        const n = String(name||'').toUpperCase().trim();
        if (n === BLINK_NAME) return 'blinkit';
        if (mtSet.has(n)) return 'mt';
        if (b2bSet.has(n)) return 'b2b';
        return null; // Shopify D2C, misc - excluded from this table
      }
      // Group by YYYY-MM
      const byMonth = {}; // {ym: {blinkit, mt, b2b}}
      function add(rows, sign){
        rows.forEach(r => {
          const ym = String(r.date||'').slice(0,7);
          if (!/^\d{4}-\d{2}$/.test(ym)) return;
          const b = bucket(r.customer_name);
          if (!b) return;
          byMonth[ym] = byMonth[ym] || {blinkit:0, mt:0, b2b:0};
          byMonth[ym][b] += sign * parseFloat(r.total||0);
        });
      }
      add(inv, +1);
      add(cn, -1);
      // Sort descending (newest first)
      const sortedMonths = Object.keys(byMonth).sort((a,b)=>b.localeCompare(a));
      // Rebuild rows
      tbody0.innerHTML = '';
      sortedMonths.forEach(ym => {
        const d = byMonth[ym];
        const tot = d.blinkit + d.mt + d.b2b;
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${fmtMonthYM(ym)}</td><td>${rupee(d.blinkit)}</td><td>${rupee(d.mt)}</td><td>${rupee(d.b2b)}</td><td>${rupee(tot)}</td>`;
        tbody0.appendChild(tr);
      });
      tbody0.dataset.sp35Done = '1';
      // Fix the second table (Secondary) if present
      if (tables[1]) {
        const tbody1 = tables[1].querySelector('tbody');
        if (tbody1 && tbody1.dataset.sp35Done !== '1') {
          // Fix labels only — leave values alone since they come from sales_blinkit (OK)
          Array.from(tbody1.querySelectorAll('tr')).forEach(tr => {
            const td0 = tr.querySelector('td');
            if (!td0) return;
            const txt = td0.textContent.trim();
            // If starts with weekday prefix, try to look at next siblings for a numeric month hint
            const m = txt.match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/);
            if (m) {
              // Can't infer year from just weekday — but we can match against tbody1 index vs sortedMonths of sales_blinkit
              // Simpler: strip the weekday prefix only
              td0.textContent = m[2];
            }
          });
          tbody1.dataset.sp35Done = '1';
        }
      }
    } catch(e) { console.error('[sp'+VERSION+'] monthly totals err', e); }
  }

  // V43: Blinkit sales reconciliation now reads LIVE from dcluttr_blinkit_date (Supabase, seeded from Dcluttr MCP)
  // Was hardcoded in V36 (from manual Blinkit Seller Hub scrape). Now auto-refreshes as Dcluttr backfills.
  // BLINKIT_RECONCILED is populated at runtime from fetchBlinkitReconciled(); falls back to last-known safe values
  // if the Supabase read fails so the page never shows a zero.
  let BLINKIT_RECONCILED = {
    '2026-11': { total_sales: 1261695, units: 1170 },
    '2026-10': { total_sales: 726935,  units: 613 }
  };
  async function fetchBlinkitReconciled() {
    try {
      // V46: pull all dcluttr_blinkit_date rows (table max ~200 rows, fits in default limit)
      const r = await fetch(SB_URL+'dcluttr_blinkit_date?select=date,sales_mrp,qty_sold&order=date.asc&limit=1000', {
        headers: {apikey: SB_KEY, Authorization: 'Bearer '+SB_KEY}
      });
      if (!r.ok) return;
      const rows = await r.json();
      const bucket = {};
      for (const row of rows) {
        const ym = String(row.date).slice(0,7);
        if (!bucket[ym]) bucket[ym] = {total_sales: 0, units: 0};
        bucket[ym].total_sales += Number(row.sales_mrp||0);
        bucket[ym].units += Number(row.qty_sold||0);
      }
      // Round to integer and merge over defaults
      for (const ym of Object.keys(bucket)) {
        BLINKIT_RECONCILED[ym] = {total_sales: Math.round(bucket[ym].total_sales), units: Math.round(bucket[ym].units)};
      }
      console.log('[sp'+VERSION+'] dcluttr_blinkit_date loaded months:', Object.keys(bucket).sort().join(','));
    } catch(e) { console.warn('[sp'+VERSION+'] dcluttr fetch err', e); }
  }
  function parseAmountLoose(s){
    if(!s) return 0;
    const m = String(s).match(/([\d.,]+)\s*(Cr|L|K)?/i);
    if(!m) return 0;
    const n = parseFloat(m[1].replace(/,/g,''));
    if(/cr/i.test(m[2]||'')) return n*1e7;
    if(/l/i.test(m[2]||'')) return n*1e5;
    if(/k/i.test(m[2]||'')) return n*1e3;
    return n;
  }
  async function patchBlinkitSalesReconcile(){
    try {
      const pg = document.getElementById('page-blinkit');
      if (pg) {
        const tables = pg.querySelectorAll('table');
        tables.forEach(t => {
          const hdrs = Array.from(t.querySelectorAll('thead th')).map(h => h.textContent.trim());
          if (!hdrs.includes('Month') || !hdrs.includes('Total sales')) return;
          const colIdx = {
            month: hdrs.indexOf('Month'),
            total: hdrs.indexOf('Total sales'),
            adSpend: hdrs.indexOf('Ad spend'),
            adSales: hdrs.indexOf('Ad sales'),
            organic: hdrs.indexOf('Organic sales'),
            tacos: hdrs.indexOf('TACoS'),
            aov: hdrs.indexOf('AOV')
          };
          Array.from(t.querySelectorAll('tbody tr')).forEach(tr => {
            const cells = Array.from(tr.querySelectorAll('td'));
            const month = cells[colIdx.month]?.textContent?.trim();
            const rec = BLINKIT_RECONCILED[month];
            if (!rec) return;
            const adSpend = parseAmountLoose(cells[colIdx.adSpend]?.textContent);
            const adSales = parseAmountLoose(cells[colIdx.adSales]?.textContent);
            const newTotal = rec.total_sales;
            const newOrganic = Math.max(0, newTotal - adSales);
            cells[colIdx.total].textContent = rupee(newTotal);
            if (colIdx.organic >= 0) cells[colIdx.organic].textContent = rupee(newOrganic);
            if (colIdx.tacos >= 0 && newTotal > 0) cells[colIdx.tacos].textContent = (adSpend/newTotal*100).toFixed(1) + '%';
            if (colIdx.aov >= 0 && rec.units > 0) cells[colIdx.aov].textContent = rupee(Math.round(newTotal/rec.units));
          });
        });
      }
      // V43: tile uses CURRENT month dynamically from BLINKIT_RECONCILED (populated by fetchBlinkitReconciled)
      const mb = monthBounds();
      const tileEl = document.getElementById('ss-blinkit-mtd');
      if (tileEl) {
        const curRec = BLINKIT_RECONCILED[mb.ym];
        if (curRec) {
          const want = rupee(curRec.total_sales);
          if (tileEl.textContent !== want) tileEl.textContent = want;
        }
        if (!tileEl.dataset.sp43Obs) {
          tileEl.dataset.sp43Obs = '1';
          new MutationObserver(() => {
            const r = BLINKIT_RECONCILED[monthBounds().ym];
            if (!r) return;
            const w = rupee(r.total_sales);
            if (tileEl.textContent !== w) tileEl.textContent = w;
          }).observe(tileEl, {childList:true, characterData:true, subtree:true});
        }
      }
      // V43: sweep stale ₹15.16L / 1410 refs on blinkit page — replace with CURRENT MONTH's live Dcluttr value
      // (was previously replacing with the hardcoded Nov value)
      if (pg) {
        const curRec = BLINKIT_RECONCILED[mb.ym] || BLINKIT_RECONCILED['2026-11'];
        if (curRec) {
          const wantRupee = rupee(curRec.total_sales);
          const wantUnits = curRec.units;
          const wantFull = String(Math.round(curRec.total_sales)).replace(/\B(?=(\d{2})+(\d)(?!\d))/g, ',');
          const walker = document.createTreeWalker(pg, NodeFilter.SHOW_TEXT, null);
          const textNodes = [];
          let n;
          while ((n = walker.nextNode())) {
            if (n.nodeValue && n.nodeValue.trim()) textNodes.push(n);
          }
          textNodes.forEach(tn => {
            let t = tn.nodeValue;
            const orig = t;
            t = t.replace(/₹\s*15[.,]?\s*16\s*L/g, wantRupee);
            t = t.replace(/₹\s*15,?16,?013/g, '₹'+wantFull);
            t = t.replace(/\b15,?16,?013\b/g, wantFull);
            t = t.replace(/\b1410\s*units/g, wantUnits + ' units');
            t = t.replace(/\b1410\b(?=\s*units|\s*$)/g, String(wantUnits));
            if (t !== orig) tn.nodeValue = t;
          });
        }
      }
      // V43: page-home ⚡ Blinkit row — patch MTD=current month, Last month=previous month from Dcluttr
      const home = document.getElementById('page-home');
      if (home) {
        const pmb = prevMonthBounds(mb);
        const curYM = mb.ym;
        const prevYM = pmb.y + '-' + String(pmb.m).padStart(2,'0');
        const curRec = BLINKIT_RECONCILED[curYM];
        const prevRec = BLINKIT_RECONCILED[prevYM];
        home.querySelectorAll('table').forEach(t => {
          const hdrs = Array.from(t.querySelectorAll('thead th, thead td')).map(h=>h.textContent.trim());
          const mtdIdx = hdrs.indexOf('This month (MTD)');
          const lastMonthIdx = hdrs.indexOf('Last month');
          const dailyAvgIdx = hdrs.indexOf('Daily avg (month)');
          if (mtdIdx < 0 && lastMonthIdx < 0) return;
          Array.from(t.querySelectorAll('tbody tr')).forEach(tr => {
            const cells = Array.from(tr.querySelectorAll('td'));
            const label = cells[0]?.textContent?.trim() || '';
            if (!/Blinkit/i.test(label)) return;
            if (mtdIdx >= 0 && cells[mtdIdx] && curRec) {
              cells[mtdIdx].textContent = rupee(curRec.total_sales);
            }
            if (lastMonthIdx >= 0 && cells[lastMonthIdx] && prevRec) {
              cells[lastMonthIdx].textContent = rupee(prevRec.total_sales);
            }
            if (dailyAvgIdx >= 0 && cells[dailyAvgIdx] && curRec) {
              const istNow = new Date(Date.now()+5.5*3600*1000);
              const day = istNow.getUTCDate();
              cells[dailyAvgIdx].textContent = rupee(Math.round(curRec.total_sales/Math.max(1,day)));
            }
          });
        });
      }
      // V45: page-monthly — idempotent. Set Blinkit cell from BLINKIT_RECONCILED, recompute Total as
      // sum of non-Total channel cells in the row (not delta math).
      const mon = document.getElementById('page-monthly');
      if (mon) {
        const MONTH_LABEL_TO_YM = {Jan:'01',Feb:'02',Mar:'03',Apr:'04',May:'05',Jun:'06',Jul:'07',Aug:'08',Sep:'09',Oct:'10',Nov:'11',Dec:'12'};
        mon.querySelectorAll('table').forEach(t => {
          const hdrs = Array.from(t.querySelectorAll('thead th, thead td')).map(h=>h.textContent.trim());
          const blinkitIdx = hdrs.findIndex(h => /Blinkit/i.test(h));
          const totalIdx = hdrs.indexOf('Total');
          if (blinkitIdx < 0) return;
          // Identify all "channel" columns: everything that's neither the month label (col 0) nor Total
          const channelIdxs = hdrs.map((h,i) => (i > 0 && i !== totalIdx) ? i : -1).filter(i => i >= 0);
          Array.from(t.querySelectorAll('tbody tr')).forEach(tr => {
            const cells = Array.from(tr.querySelectorAll('td'));
            const monthLbl = cells[0]?.textContent?.trim() || '';
            // Parse "Nov 2026" or "Nov '26" -> "2026-11"
            const m = monthLbl.match(/([A-Z][a-z]{2})[\s']*(\d{2,4})/);
            if (!m) return;
            let yr = m[2];
            if (yr.length === 2) yr = '20' + yr;
            const ym = yr + '-' + (MONTH_LABEL_TO_YM[m[1]] || '');
            const rec = BLINKIT_RECONCILED[ym];
            if (!rec) return;
            // Set Blinkit cell idempotently
            const targetBlinkit = rupee(rec.total_sales);
            if (cells[blinkitIdx] && cells[blinkitIdx].textContent.trim() !== targetBlinkit) {
              cells[blinkitIdx].textContent = targetBlinkit;
            }
            // Recompute Total by summing channel cells
            if (totalIdx >= 0 && cells[totalIdx]) {
              let sum = 0;
              channelIdxs.forEach(ci => {
                if (cells[ci]) sum += parseAmountLoose(cells[ci].textContent);
              });
              const targetTotal = rupee(Math.max(0, Math.round(sum)));
              if (cells[totalIdx].textContent.trim() !== targetTotal) {
                cells[totalIdx].textContent = targetTotal;
              }
            }
          });
        });
      }
    } catch(e) { console.error('[sp'+VERSION+'] blinkit reconcile err', e); }
  }

  // V41: persistent observer that re-runs blinkit reconcile when SPA re-renders page-blinkit/home/monthly
  // V48: same observer also re-injects the Dcluttr Live panel when page-blinkit gets rebuilt by the SPA
  // V51: wrap entire reconcile cycle in __spSelfMutating + add min-interval guard to prevent rapid fire
  let __blinkitReconcilePending = false;
  let __lastReconcileAt = 0;
  function __scheduleBlinkitReconcile(){
    if (__blinkitReconcilePending) return;
    // V51: enforce 1000ms minimum between reconciles regardless of what fires them
    const sinceLast = Date.now() - __lastReconcileAt;
    const delay = Math.max(300, 1000 - sinceLast);
    __blinkitReconcilePending = true;
    setTimeout(async () => {
      __blinkitReconcilePending = false;
      __lastReconcileAt = Date.now();
      __spSelfMutating++;
      try {
        try { await patchBlinkitSalesReconcile(); } catch(e){}
        try {
          const bk = document.getElementById('page-blinkit');
          if (bk && !document.getElementById('sp-dcluttr-live-panel')) {
            await renderDcluttrLivePanel();
          }
        } catch(e){}
      } finally {
        // Let mutations settle before clearing flag
        setTimeout(() => { __spSelfMutating = Math.max(0, __spSelfMutating - 1); }, 500);
      }
    }, delay);
  }
  function __installBlinkitReconcileObservers(){
    ['page-blinkit','page-home','page-monthly'].forEach(pid => {
      const el = document.getElementById(pid);
      if (!el || el.dataset.sp41Obs) return;
      el.dataset.sp41Obs = '1';
      new MutationObserver(muts => {
        // V51: skip observer trigger when it's our OWN DOM write (prevents render→observer→render loop)
        if (__spSelfMutating > 0) return;
        // V48: trigger on ANY childList mutation in page-blinkit (so panel gets re-injected after SPA rebuild)
        // OR when stale reconcile values appear anywhere
        for (const m of muts) {
          if (m.type === 'characterData' || m.addedNodes.length > 0 || m.removedNodes.length > 0) {
            // V51: skip mutations that are only inside our own panel subtree
            const target = m.target;
            if (target && target.closest && target.closest('#sp-dcluttr-live-panel, #sp-dcluttr-home-tile')) continue;
            // Trigger on any structural change to page-blinkit (ensures panel re-injection)
            if (pid === 'page-blinkit') {
              __scheduleBlinkitReconcile();
              return;
            }
            // For other pages, only re-run if stale values are present
            const txt = el.textContent || '';
            if (/15[.,]?16|15,?16,?013|1410/.test(txt)) {
              __scheduleBlinkitReconcile();
              return;
            }
          }
        }
      }).observe(el, {childList:true, characterData:true, subtree:true});
    });
  }

  // V42: sync-button safety net
  // Problem: the dashboard's Zoho/Shopify sync buttons set text to "Syncing from ..." + disabled=true,
  //         but if the webhook call throws or the handler never resets, the button stays frozen forever
  //         even though the backend data refresh (observable in console / Supabase) succeeded.
  // Fix:    install a click-listener that captures the original label, then watches the button and
  //         auto-restores it after 90s OR as soon as a console log says "sync complete"/"Inventory rewritten".
  const SYNC_BTN_SELECTORS = [
    '#btnZohoRefresh', '#btnDispRefresh', '#shopifySyncBtn', '#srkSyncNowBtn',
    '#b2bSyncBtn', '#mtZohoSyncBtn', '#btnClRefresh'
  ];
  const __syncBtnOrig = new WeakMap();
  function __rememberBtn(btn) {
    if (__syncBtnOrig.has(btn)) return;
    __syncBtnOrig.set(btn, { html: btn.innerHTML, text: btn.textContent });
  }
  function __resetBtn(btn) {
    const orig = __syncBtnOrig.get(btn);
    if (!orig) return;
    btn.disabled = false;
    btn.innerHTML = orig.html;
  }
  function __installSyncBtnSafetyNet() {
    SYNC_BTN_SELECTORS.forEach(sel => {
      const btn = document.querySelector(sel);
      if (!btn || btn.dataset.sp42SafetyNet) return;
      btn.dataset.sp42SafetyNet = '1';
      __rememberBtn(btn);
      btn.addEventListener('click', () => {
        __rememberBtn(btn);
        // hard timeout: restore after 90s no matter what
        setTimeout(() => {
          if (btn.disabled || /sync|ing|loading|refresh/i.test(btn.textContent) && !btn.textContent.trim().startsWith(__syncBtnOrig.get(btn).text.trim().slice(0,8))) {
            __resetBtn(btn);
          }
        }, 90000);
      }, true);
    });
  }
  // Also watch console for sync-complete signals and reset any stuck buttons
  (function watchConsoleForSyncComplete(){
    const origLog = console.log.bind(console);
    console.log = function(...args){
      try {
        const line = args.map(a => typeof a === 'string' ? a : '').join(' ');
        if (/sync complete|rewritten from Zoho|Shopify sync complete/i.test(line)) {
          // reset any sync button currently in "syncing" state
          SYNC_BTN_SELECTORS.forEach(sel => {
            const btn = document.querySelector(sel);
            if (btn && (btn.disabled || /sync/i.test(btn.textContent))) __resetBtn(btn);
          });
        }
      } catch(e){}
      return origLog(...args);
    };
  })();

  async function runAll(){
    await patchHomeTopTiles();
    patchInventoryHideLegacy();
    await patchInventoryFromZoho();
    await patchInventoryRawAndPackaging();
    await patchSalesByChannel();
    await patchHomeOverview();
    await patchHomeSalesPSS();
    await patchShopifyOverview();
    await patchToday();
    await patchShopifyPanel();
    await patchShopifyBrokenTiles();
    await patchAmazonBrokenTiles();
    await patchBlinkitAdsTable();
    await patchHomeAdvertisingCost();
    await patchMonthlyTotalsPage();
    await fetchBlinkitReconciled();
    await patchBlinkitSalesReconcile();
    await renderDcluttrLivePanel();
    await renderDcluttrHomepageTile();
    await renderSalesChannelDonut();
    __installBlinkitReconcileObservers();
    __installSyncBtnSafetyNet();
    await patchScorecard();
  }

  // V62: donut chart attached to the homepage Sales-by-Channel table — reads from Supabase directly
  async function renderSalesChannelDonut() {
    try {
      const home = document.getElementById('page-home');
      if (!home) return;
      const channelTable = Array.from(home.querySelectorAll('table')).find(t => {
        const hdrs = Array.from(t.querySelectorAll('thead th, thead td')).map(h => h.textContent.trim());
        return hdrs.includes('Channel') && (hdrs.includes('This month (MTD)') || hdrs.includes('Last month'));
      });
      if (!channelTable) return;

      // Determine current & prev month bounds
      const mb = monthBounds();
      const pmb = prevMonthBounds(mb);
      const monthRange = m => {
        const first = m.y+'-'+String(m.m).padStart(2,'0')+'-01';
        const nY = m.m===12?m.y+1:m.y, nM = m.m===12?1:m.m+1;
        const nextFirst = nY+'-'+String(nM).padStart(2,'0')+'-01';
        return {gte: first, lt: nextFirst, ym: m.y+'-'+String(m.m).padStart(2,'0')};
      };
      const curR = monthRange(mb);
      const prevR = monthRange(pmb);

      // V66: Indian FY runs Apr 1 → Mar 31. Compute FYTD bounds (FY start → end of current month).
      const fyStartYear = mb.m >= 4 ? mb.y : mb.y - 1;
      const fyGte = fyStartYear + '-04-01';
      const fyLt = curR.lt; // through end of current month (same upper bound as MTD)
      const fyMonths = []; // list of ym strings in FYTD
      {
        let yy = fyStartYear, mm = 4;
        while (yy < mb.y || (yy === mb.y && mm <= mb.m)) {
          fyMonths.push(yy + '-' + String(mm).padStart(2,'0'));
          mm++;
          if (mm > 12) { mm = 1; yy++; }
        }
      }
      const fyLabel = 'FY' + String((fyStartYear + 1) % 100).padStart(2,'0');

      const hdr = {apikey: SB_KEY, Authorization: 'Bearer '+SB_KEY};
      const paginate = async (url) => {
        let all = [], off = 0;
        for (let i = 0; i < 20; i++) {
          const r = await fetch(url + '&limit=1000&offset='+off, {headers:hdr});
          const b = await r.json();
          if (!Array.isArray(b) || b.length === 0) break;
          all = all.concat(b);
          if (b.length < 1000) break;
          off += 1000;
        }
        return all;
      };

      // Fetch all sources for current month + previous month + FYTD
      const [mtCustR, b2bCustR, shopCur, shopPrev, shopFy, invCur, invPrev, invFy, amzMonthly] = await Promise.all([
        fetch(SB_URL+'mt_customers?select=customer_name', {headers:hdr}).then(r=>r.json()).catch(()=>[]),
        fetch(SB_URL+'b2b_customers?select=customer_name', {headers:hdr}).then(r=>r.json()).catch(()=>[]),
        paginate(SB_URL+'sales_shopify?select=total&order_date=gte.'+curR.gte+'&order_date=lt.'+curR.lt),
        paginate(SB_URL+'sales_shopify?select=total&order_date=gte.'+prevR.gte+'&order_date=lt.'+prevR.lt),
        paginate(SB_URL+'sales_shopify?select=total&order_date=gte.'+fyGte+'&order_date=lt.'+fyLt),
        paginate(SB_URL+'zoho_invoices?select=customer_name,total&date=gte.'+curR.gte+'&date=lt.'+curR.lt),
        paginate(SB_URL+'zoho_invoices?select=customer_name,total&date=gte.'+prevR.gte+'&date=lt.'+prevR.lt),
        paginate(SB_URL+'zoho_invoices?select=customer_name,total&date=gte.'+fyGte+'&date=lt.'+fyLt),
        fetch(SB_URL+'amazon_monthly?select=month,ordered_product_sales&order=month.desc&limit=24', {headers:hdr}).then(r=>r.json()).catch(()=>[])
      ]);

      const mtNames = new Set((Array.isArray(mtCustR)?mtCustR:[]).map(c => (c.customer_name||'').toUpperCase().trim()));
      const b2bNames = new Set((Array.isArray(b2bCustR)?b2bCustR:[]).map(c => (c.customer_name||'').toUpperCase().trim()));
      const BLINKIT_NAME = 'BLINK COMMERCE PRIVATE LIMITED (MH)';
      const sum = (arr, col='total') => arr.reduce((s,r) => s + Number(r[col]||0), 0);

      // V67: Compute Primary (sell-in, Zoho-sourced) AND Secondary (consumer offtake) separately per channel.
      const BLK_UP = BLINKIT_NAME.toUpperCase();
      const isMT = n => mtNames.has(n);
      const isB2B = n => b2bNames.has(n);
      const inv = (arr, pred) => sum((arr||[]).filter(i => pred((i.customer_name||'').toUpperCase().trim())));

      // ---------- SECONDARY (consumer offtake / sell-out) ----------
      // Blinkit secondary: Dcluttr sales_mrp (consumer orders on Blinkit platform)
      const blkSecCur = (BLINKIT_RECONCILED[curR.ym] || {}).total_sales || 0;
      const blkSecPrev = (BLINKIT_RECONCILED[prevR.ym] || {}).total_sales || 0;
      const blkSecFy = fyMonths.reduce((s, ym) => s + ((BLINKIT_RECONCILED[ym] || {}).total_sales || 0), 0);
      // Amazon secondary: Seller Central ordered_product_sales (consumer GMV)
      const amzFind = ym => (Array.isArray(amzMonthly)?amzMonthly:[]).find(r => String(r.month||'').startsWith(ym));
      const amzSecCur = Number(amzFind(curR.ym)?.ordered_product_sales || 0);
      const amzSecPrev = Number(amzFind(prevR.ym)?.ordered_product_sales || 0);
      const amzSecFy = (Array.isArray(amzMonthly)?amzMonthly:[])
        .filter(r => fyMonths.includes(String(r.month||'').slice(0,7)))
        .reduce((s, r) => s + Number(r.ordered_product_sales || 0), 0);
      // Shopify secondary = primary (D2C: no distributor)
      const shopCurSum = sum(shopCur), shopPrevSum = sum(shopPrev), shopFySum = sum(shopFy);

      // ---------- PRIMARY (sell-in, Zoho-invoiced revenue Curio books) ----------
      // Blinkit primary: Zoho invoices to BLINK COMMERCE
      const blkPriCur = inv(invCur, n => n === BLK_UP);
      const blkPriPrev = inv(invPrev, n => n === BLK_UP);
      const blkPriFy = inv(invFy, n => n === BLK_UP);
      // Amazon primary: same source as secondary (Seller Central is where Curio books the revenue — no separate Zoho invoice to Amazon)
      const amzPriCur = amzSecCur, amzPriPrev = amzSecPrev, amzPriFy = amzSecFy;
      // Shopify primary: same as secondary
      const shopPriCur = shopCurSum, shopPriPrev = shopPrevSum, shopPriFy = shopFySum;
      // MT primary: Zoho invoices to MT customers
      const mtPriCur = inv(invCur, isMT);
      const mtPriPrev = inv(invPrev, isMT);
      const mtPriFy = inv(invFy, isMT);
      // B2B primary: Zoho invoices to strict B2B customers
      const b2bPriCur = inv(invCur, isB2B);
      const b2bPriPrev = inv(invPrev, isB2B);
      const b2bPriFy = inv(invFy, isB2B);

      const channelsPrimary = [
        {label: 'Blinkit', mtd: blkPriCur, last: blkPriPrev, fy: blkPriFy},
        {label: 'Amazon', mtd: amzPriCur, last: amzPriPrev, fy: amzPriFy},
        {label: 'Shopify', mtd: shopPriCur, last: shopPriPrev, fy: shopPriFy},
        {label: 'Modern Trade', mtd: mtPriCur, last: mtPriPrev, fy: mtPriFy},
        {label: 'B2B', mtd: b2bPriCur, last: b2bPriPrev, fy: b2bPriFy}
      ];
      // Secondary only exists for Blinkit, Amazon, Shopify. MT/B2B secondary isn't available (distributors don't share sell-through).
      const channelsSecondary = [
        {label: 'Blinkit', mtd: blkSecCur, last: blkSecPrev, fy: blkSecFy},
        {label: 'Amazon', mtd: amzSecCur, last: amzSecPrev, fy: amzSecFy},
        {label: 'Shopify', mtd: shopCurSum, last: shopPrevSum, fy: shopFySum}
      ];

      const buildData = (chans, field) => chans.map(c => ({label: c.label, value: c[field]})).filter(c => c.value > 0).sort((a,b) => b.value - a.value).slice(0, 5);
      const priMtd = buildData(channelsPrimary, 'mtd');
      const priLast = buildData(channelsPrimary, 'last');
      const priFy = buildData(channelsPrimary, 'fy');
      const secMtd = buildData(channelsSecondary, 'mtd');
      const secLast = buildData(channelsSecondary, 'last');
      const secFy = buildData(channelsSecondary, 'fy');
      if (!priMtd.length && !priLast.length && !priFy.length && !secMtd.length && !secLast.length && !secFy.length) return;

      const COLOR_MAP = {'Blinkit':'#7c5cff', 'B2B':'#f87171', 'Modern Trade':'#fbbf24', 'Shopify':'#ec4899', 'Amazon':'#60a5fa'};
      const colorFor = label => COLOR_MAP[label] || '#94a3b8';
      const fmtInr = v => v >= 1e7 ? '₹'+(v/1e7).toFixed(2)+'Cr' : v >= 1e5 ? '₹'+(v/1e5).toFixed(2)+'L' : v >= 1000 ? '₹'+(v/1000).toFixed(1)+'K' : '₹'+Math.round(v);

      // Build donut panel
      const panel = document.createElement('div');
      panel.id = 'sp-channel-donut';
      panel.style.cssText = 'margin:14px 0; padding:16px 18px; background:#fff; border:1px solid #e5e7eb; border-radius:8px; max-width:100%;';

      // SVG geometry — one donut
      const CW = 400, CH = 220;
      const cx = CW/2, cy = CH - 18;
      const outerR = 130, innerR = 90;
      const GAP_RAD = 0.012;

      function donutWedge(a1, a2) {
        const span = a1 - a2;
        const largeArc = span > Math.PI ? 1 : 0;
        const cos = Math.cos, sin = Math.sin;
        const pO1x = cx + outerR*cos(a1), pO1y = cy - outerR*sin(a1);
        const pO2x = cx + outerR*cos(a2), pO2y = cy - outerR*sin(a2);
        const pI2x = cx + innerR*cos(a2), pI2y = cy - innerR*sin(a2);
        const pI1x = cx + innerR*cos(a1), pI1y = cy - innerR*sin(a1);
        return 'M '+pO1x.toFixed(2)+' '+pO1y.toFixed(2)
             + ' A '+outerR+' '+outerR+' 0 '+largeArc+' 1 '+pO2x.toFixed(2)+' '+pO2y.toFixed(2)
             + ' L '+pI2x.toFixed(2)+' '+pI2y.toFixed(2)
             + ' A '+innerR+' '+innerR+' 0 '+largeArc+' 0 '+pI1x.toFixed(2)+' '+pI1y.toFixed(2)
             + ' Z';
      }

      function renderDonutHtml(topN, windowLabel, emptyMsg) {
        let h = '';
        h += '<div style="flex:1; min-width:300px;">';
        h += '<div style="font-size:12px; color:#6b7280; text-align:center; margin-bottom:6px; font-weight:500;">'+windowLabel+'</div>';
        if (topN.length === 0) {
          h += '<div style="height:220px; display:flex; align-items:center; justify-content:center; color:#9ca3af; font-size:13px;">'+(emptyMsg||'No data yet')+'</div>';
          h += '</div>';
          return h;
        }
        const totalAll = topN.reduce((s,c) => s + c.value, 0);
        const totalShown = totalAll;
        let arcSegments = '';
        let angleStart = Math.PI;
        const useGap = topN.length > 1;
        topN.forEach((c) => {
          const span = (c.value / totalShown) * Math.PI;
          const gap = useGap ? GAP_RAD/2 : 0;
          const a1 = angleStart - gap;
          const a2 = angleStart - span + gap;
          arcSegments += '<path d="'+donutWedge(a1, a2)+'" fill="'+colorFor(c.label)+'" stroke="#fff" stroke-width="0.5"/>';
          angleStart -= span;
        });
        h += '<svg viewBox="0 0 '+CW+' '+CH+'" style="width:100%; max-width:400px; height:220px; display:block; margin:0 auto;" preserveAspectRatio="xMidYMax meet">';
        h += arcSegments;
        h += '<text x="'+cx+'" y="'+(cy - 42)+'" text-anchor="middle" font-size="12" fill="#9ca3af" font-weight="500" letter-spacing="0.5">TOTAL</text>';
        h += '<text x="'+cx+'" y="'+(cy - 14)+'" text-anchor="middle" font-size="26" fill="#111827" font-weight="700" font-variant-numeric="tabular-nums">'+fmtInr(totalAll)+'</text>';
        h += '</svg>';
        // Legend
        h += '<div style="display:flex; flex-direction:column; gap:10px; margin-top:12px;">';
        topN.forEach((c) => {
          const pct = totalAll > 0 ? (c.value/totalAll*100) : 0;
          h += '<div style="display:flex; align-items:center; justify-content:space-between; font-size:14px;">';
          h += '<div style="display:flex; align-items:center; gap:10px;">';
          h += '<span style="display:inline-block; width:10px; height:10px; background:'+colorFor(c.label)+'; border-radius:50%;"></span>';
          h += '<span style="color:#111827;">'+c.label+'</span>';
          h += '</div>';
          h += '<div style="display:flex; align-items:center; gap:14px;">';
          h += '<span style="font-weight:700; color:#111827; font-variant-numeric:tabular-nums;">'+fmtInr(c.value)+'</span>';
          h += '<span style="background:#f3f4f6; color:#6b7280; padding:2px 8px; border-radius:4px; font-size:12px; font-weight:500; font-variant-numeric:tabular-nums; min-width:46px; text-align:center;">'+pct.toFixed(1)+'%</span>';
          h += '</div>';
          h += '</div>';
        });
        h += '</div>';
        h += '</div>';
        return h;
      }

      let html = '';
      html += '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">';
      html += '<div style="display:flex; align-items:center; gap:8px;">';
      html += '<div style="width:22px; height:22px; background:#fef08a; border-radius:4px; display:flex; align-items:center; justify-content:center; font-size:12px;">💰</div>';
      html += '<div style="font-weight:600; font-size:15px; color:#111827;">Sales by Channel</div>';
      html += '</div>';
      html += '</div>';
      // V67: Two sections — Primary (sell-in) and Secondary (consumer offtake) — 3 donuts each
      const sectionHdr = (title, sub) =>
        '<div style="display:flex; align-items:baseline; gap:10px; margin:14px 0 6px; padding-bottom:4px; border-bottom:1px solid #e5e7eb;">'
      + '<div style="font-size:13px; font-weight:700; color:#111827; letter-spacing:0.3px;">'+title+'</div>'
      + '<div style="font-size:11px; color:#6b7280; font-weight:400;">'+sub+'</div>'
      + '</div>';

      html += sectionHdr('PRIMARY', 'Sell-in · what Curio invoices (books as revenue)');
      html += '<div style="display:flex; gap:20px; flex-wrap:wrap;">';
      html += renderDonutHtml(priLast, 'Last month');
      html += renderDonutHtml(priMtd, 'This month (MTD)', 'No invoices yet this month');
      html += renderDonutHtml(priFy, fyLabel + ' YTD');
      html += '</div>';

      html += sectionHdr('SECONDARY', 'Consumer offtake · Blinkit/Amazon/Shopify only (MT/B2B sell-through not tracked)');
      html += '<div style="display:flex; gap:20px; flex-wrap:wrap;">';
      html += renderDonutHtml(secLast, 'Last month');
      html += renderDonutHtml(secMtd, 'This month (MTD)', 'No consumer sales yet this month');
      html += renderDonutHtml(secFy, fyLabel + ' YTD');
      html += '</div>';

      panel.innerHTML = html;

      // Signature + idempotent injection (include both views)
      const sig = JSON.stringify({
        pri: {
          mtd: priMtd.map(d => ({l:d.label, v:Math.round(d.value)})),
          last: priLast.map(d => ({l:d.label, v:Math.round(d.value)})),
          fy: priFy.map(d => ({l:d.label, v:Math.round(d.value)}))
        },
        sec: {
          mtd: secMtd.map(d => ({l:d.label, v:Math.round(d.value)})),
          last: secLast.map(d => ({l:d.label, v:Math.round(d.value)})),
          fy: secFy.map(d => ({l:d.label, v:Math.round(d.value)}))
        }
      });
      const existing = document.getElementById('sp-channel-donut');
      if (existing && existing.dataset.sp67Sig === sig) return;
      panel.dataset.sp67Sig = sig;

      __spSelfMutating++;
      try {
        // Insert right after the Sales-by-Channel table's container (closest card/section)
        let container = channelTable.closest('.card, section, div');
        while (container && container.parentElement !== home) container = container.parentElement;
        if (existing) existing.replaceWith(panel);
        else if (container) container.insertAdjacentElement('afterend', panel);
        else channelTable.insertAdjacentElement('afterend', panel);
      } finally {
        setTimeout(() => { __spSelfMutating = Math.max(0, __spSelfMutating - 1); }, 500);
      }
      console.log('[sp'+VERSION+'] Sales-by-Channel donut rendered — '+topN.length+' channels, total '+fmtInr(totalAll));
    } catch(e) { console.error('[sp'+VERSION+'] renderSalesChannelDonut err', e); }
  }

  // V50: Compact Blinkit Live tile on homepage with health signals
  async function renderDcluttrHomepageTile() {
    try {
      const home = document.getElementById('page-home');
      if (!home) return;
      const hdrs = {apikey: SB_KEY, Authorization: 'Bearer '+SB_KEY};
      const mb = monthBounds();
      const pmb = prevMonthBounds(mb);
      const prevYM = pmb.y + '-' + String(pmb.m).padStart(2,'0');

      // V57: also fetch city data for current and prev month (current month may be sparse early in the month)
      const [date_rows, sku_rows, ads_rows, wh_rows, city_cur_rows, city_prev_rows] = await Promise.all([
        fetch(SB_URL+'dcluttr_blinkit_date?select=date,sales_mrp,qty_sold,wt_osa_pct&order=date.desc&limit=90', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_sku?select=sales_mrp,avg_osa_pct,open_po_qty,product_name&month=eq.'+prevYM+'&order=sales_mrp.desc&limit=10', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_ads?select=*&order=month.desc&limit=2', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_warehouse?select=*&order=snapshot_date.desc&limit=1', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_city?select=city,sales_mrp,qty_sold,wt_osa_pct,ad_sov&month=eq.'+mb.ym+'&order=sales_mrp.desc&limit=12', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_city?select=city,sales_mrp,qty_sold,wt_osa_pct,ad_sov&month=eq.'+prevYM+'&order=sales_mrp.desc&limit=12', {headers:hdrs}).then(r=>r.json())
      ]);

      // Compute signals
      const buckets = {};
      (Array.isArray(date_rows)?date_rows:[]).forEach(r => {
        const ym = String(r.date).slice(0,7);
        if (!buckets[ym]) buckets[ym] = {sales:0, units:0, osa_s:0, osa_d:0};
        buckets[ym].sales += Number(r.sales_mrp||0);
        buckets[ym].units += Number(r.qty_sold||0);
        if (Number(r.wt_osa_pct||0) > 0) { buckets[ym].osa_s += Number(r.wt_osa_pct); buckets[ym].osa_d += 1; }
      });
      const cur = buckets[mb.ym] || {sales:0, units:0, osa_s:0, osa_d:0};
      const prev = buckets[prevYM] || {sales:0, units:0, osa_s:0, osa_d:0};
      const curOsa = cur.osa_d > 0 ? (cur.osa_s/cur.osa_d) : null;
      const topSkus = Array.isArray(sku_rows) ? sku_rows : [];
      const osaAlerts = topSkus.filter(s => Number(s.avg_osa_pct||0) < 20 && Number(s.sales_mrp||0) > 10000).length;
      const noPoAlerts = topSkus.filter(s => Number(s.open_po_qty||0) === 0 && Number(s.avg_osa_pct||0) < 30 && Number(s.sales_mrp||0) > 5000).length;
      const lastAd = (Array.isArray(ads_rows) && ads_rows[0]) ? ads_rows[0] : null;
      const prevAd = (Array.isArray(ads_rows) && ads_rows[1]) ? ads_rows[1] : null;
      const warehouse = Array.isArray(wh_rows) && wh_rows[0] ? wh_rows[0] : null;
      const doi = (warehouse && warehouse.sales_last_30d > 0) ? Math.round(warehouse.total_sellable_qty / (warehouse.sales_last_30d/30)) : null;

      const fmtInr = v => v >= 100000 ? '₹'+(v/100000).toFixed(1)+'L' : (v >= 1000 ? '₹'+(v/1000).toFixed(0)+'K' : '₹'+Math.round(v));

      // Build compact tile
      const tile = document.createElement('section');
      tile.id = 'sp-dcluttr-home-tile';
      tile.style.cssText = 'margin:12px 0; border:1px solid #d1d5db; border-radius:6px; background:#fff; overflow:hidden; font-size:12px;';

      const istNow = new Date(Date.now()+5.5*3600*1000);
      const day = istNow.getUTCDate();
      const monthRunRate = cur.sales > 0 ? Math.round(cur.sales / day * 30) : 0;
      const momArrow = (monthRunRate > 0 && prev.sales > 0) ? (monthRunRate >= prev.sales ? '▲' : '▼') : '';
      const momColor = (monthRunRate > 0 && prev.sales > 0) ? (monthRunRate >= prev.sales ? '#16a34a' : '#dc2626') : '#6b7280';
      const momPct = (monthRunRate > 0 && prev.sales > 0) ? Math.round((monthRunRate - prev.sales) / prev.sales * 100) : 0;

      let html = '';
      html += '<div style="padding:8px 12px; background:#1f2937; color:#f9fafb; display:flex; justify-content:space-between; align-items:center;">';
      html += '<span style="font-weight:600;">⚡ Blinkit Live — from Dcluttr</span>';
      html += '<span style="font-size:11px; opacity:0.75;">brand 1833 · last: '+(date_rows[0]?.date||'—')+'</span>';
      html += '</div>';

      html += '<div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:1px; background:#e5e7eb;">';
      const kpiMini = (label, val, sub, color) => `<div style="background:#fff; padding:8px 10px;"><div style="font-size:10px; color:#6b7280; text-transform:uppercase; letter-spacing:0.05em;">${label}</div><div style="font-size:14px; font-weight:700; color:${color||'#111827'}; margin-top:2px;">${val}</div>${sub?'<div style="font-size:10px; color:#6b7280; margin-top:1px;">'+sub+'</div>':''}</div>`;
      html += kpiMini('MTD', fmtInr(cur.sales), day+' days · '+cur.units+'u');
      html += kpiMini('Run-rate vs prev', momArrow+' '+(momPct>=0?'+':'')+momPct+'%', fmtInr(monthRunRate)+' / mo', momColor);
      html += kpiMini('Avg OSA %', curOsa !== null ? curOsa.toFixed(1)+'%' : '—', 'weighted');
      if (warehouse) html += kpiMini('DOI', doi ? doi+'d' : '—', (warehouse.total_sellable_qty||0)+'u stock');
      html += kpiMini('OSA alerts', osaAlerts > 0 ? '🔴 '+osaAlerts : '✓ 0', '<20% on top SKUs', osaAlerts > 0 ? '#dc2626' : '#16a34a');
      html += kpiMini('No-PO alerts', noPoAlerts > 0 ? '⚠ '+noPoAlerts : '✓ 0', 'needs reorder', noPoAlerts > 0 ? '#d97706' : '#16a34a');
      if (lastAd) {
        const roas = Number(lastAd.roi||0);
        const roasColor = roas < 1.5 && roas > 0 ? '#dc2626' : roas < 2.5 && roas > 0 ? '#d97706' : roas >= 2.5 ? '#16a34a' : '#6b7280';
        html += kpiMini('Last-month ROAS', roas > 0 ? roas.toFixed(2) : '—', 'spend '+fmtInr(Number(lastAd.ad_spend||0)), roasColor);
      }
      html += '</div>';

      // V60: Top Cities tile removed from homepage. Donut now goes on Sales-by-Channel section (see renderHomepageSalesChannelDonut)
      const curHasCities = false; // disable the old Top Cities block
      const effectiveCities = [];
      const effectiveCityLabel = mb.ym;
      const prevByCity = {};

      if (effectiveCities.length > 0) {
        const sorted = effectiveCities.slice().sort((a,b) => Number(b.sales_mrp||0) - Number(a.sales_mrp||0));
        const totalAll = sorted.reduce((s,c) => s + Number(c.sales_mrp||0), 0);
        const top4 = sorted.slice(0, 4);
        const monthLabelFn = ym => { const m = String(ym).match(/^(\d{4})-(\d{2})$/); const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return m ? months[parseInt(m[2],10)-1]+" '"+m[1].slice(2) : ym; };

        // Dcluttr brand colors (match screenshot)
        const CITY_COLORS = ['#7c5cff', '#f87171', '#fbbf24', '#ec4899'];

        html += '<div style="padding:16px 18px; background:#fff; border-top:1px solid #e5e7eb; border-radius:0 0 6px 6px;">';
        // Title row
        html += '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">';
        html += '<div style="display:flex; align-items:center; gap:8px;">';
        html += '<div style="width:22px; height:22px; background:#fef08a; border-radius:4px; display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:700; color:#111;">⚡</div>';
        html += '<div style="font-weight:600; font-size:15px; color:#111827;">Top Cities</div>';
        html += '</div>';
        html += '<div style="font-size:11px; color:#6b7280;">'+monthLabelFn(effectiveCityLabel)+(curHasCities?'':' · last mo.')+'</div>';
        html += '</div>';

        // Half-donut SVG — stroke-based arcs with rounded caps (Dcluttr style)
        const CW = 420, CH = 200;
        const cx = CW/2, cy = CH - 30;
        const outerR = 125, innerR = 85;
        const midR = (outerR + innerR) / 2;
        const strokeW = outerR - innerR;
        const totalTop4 = top4.reduce((s,c) => s + Number(c.sales_mrp||0), 0);
        const GAP_RAD = 0.035; // ~2° gap between segments

        // Normalize segments to fill the full 180°, in proportion to top-4 values
        let arcSegments = '';
        let angleStart = Math.PI;
        top4.forEach((c, idx) => {
          const v = Number(c.sales_mrp||0);
          const span = (v / totalTop4) * Math.PI;
          // Trim half the gap from each end so there's visible breathing room between neighbors
          const a1 = angleStart - GAP_RAD/2;
          const a2 = angleStart - span + GAP_RAD/2;
          const color = CITY_COLORS[idx];

          const x1 = cx + midR * Math.cos(a1);
          const y1 = cy - midR * Math.sin(a1);
          const x2 = cx + midR * Math.cos(a2);
          const y2 = cy - midR * Math.sin(a2);
          const largeArc = (a1 - a2) > Math.PI ? 1 : 0;

          const d = 'M '+x1+' '+y1+' A '+midR+' '+midR+' 0 '+largeArc+' 0 '+x2+' '+y2;
          arcSegments += '<path d="'+d+'" stroke="'+color+'" stroke-width="'+strokeW+'" stroke-linecap="round" fill="none"/>';
          angleStart -= span;
        });

        let svg = '<svg viewBox="0 0 '+CW+' '+CH+'" style="width:100%; max-width:440px; height:200px; display:block; margin:0 auto;" preserveAspectRatio="xMidYMax meet">';
        svg += arcSegments;
        // Center labels inside the arc
        svg += '<text x="'+cx+'" y="'+(cy - 36)+'" text-anchor="middle" font-size="13" fill="#9ca3af" font-weight="400">Total</text>';
        svg += '<text x="'+cx+'" y="'+(cy - 8)+'" text-anchor="middle" font-size="28" fill="#111827" font-weight="700" font-variant-numeric="tabular-nums">₹ '+(totalAll >= 100000 ? (totalAll/100000).toFixed(2)+'L' : totalAll >= 1000 ? (totalAll/1000).toFixed(1)+'K' : totalAll)+'</text>';
        svg += '</svg>';
        html += svg;

        // Legend below the arc
        html += '<div style="display:flex; flex-direction:column; gap:10px; margin-top:12px;">';
        top4.forEach((c, idx) => {
          const v = Number(c.sales_mrp||0);
          const pct = totalAll > 0 ? (v/totalAll*100) : 0;
          const cityLabel = String(c.city||'');
          html += '<div style="display:flex; align-items:center; justify-content:space-between; font-size:14px;">';
          html += '<div style="display:flex; align-items:center; gap:10px;">';
          html += '<span style="display:inline-block; width:10px; height:10px; background:'+CITY_COLORS[idx]+'; border-radius:50%;"></span>';
          html += '<span style="color:#111827;">'+cityLabel+'</span>';
          html += '</div>';
          html += '<div style="display:flex; align-items:center; gap:14px;">';
          html += '<span style="font-weight:700; color:#111827; font-variant-numeric:tabular-nums;">'+fmtInr(v)+'</span>';
          html += '<span style="background:#f3f4f6; color:#6b7280; padding:2px 8px; border-radius:4px; font-size:12px; font-weight:500; font-variant-numeric:tabular-nums; min-width:44px; text-align:center;">'+pct.toFixed(1)+'%</span>';
          html += '</div>';
          html += '</div>';
        });
        html += '</div>';
        html += '</div>';
      }

      // V52: data signature short-circuit
      const sig = JSON.stringify({
        mtd: Math.round(cur.sales), units: cur.units, osa: curOsa ? Math.round(curOsa*10)/10 : null,
        doi: doi, wh: warehouse?.total_sellable_qty || null,
        osaAlerts, noPoAlerts,
        roas: lastAd ? Math.round(Number(lastAd.roi||0)*100)/100 : null,
        cities: (Array.isArray(effectiveCities)?effectiveCities:[]).map(c => ({c:c.city, s:Math.round(Number(c.sales_mrp||0))}))
      });
      const existingTile = document.getElementById('sp-dcluttr-home-tile');
      if (existingTile && existingTile.dataset.sp52Sig === sig) {
        return;
      }
      tile.dataset.sp52Sig = sig;
      tile.innerHTML = html;

      __spSelfMutating++;
      try {
        if (existingTile) { existingTile.replaceWith(tile); return; }
        // Best insertion: right after the KPI row or sales-by-channel section
        const anchor = Array.from(home.querySelectorAll('table')).find(t => {
          const hdrs = Array.from(t.querySelectorAll('thead th, thead td')).map(h=>h.textContent.trim());
          return hdrs.includes('Channel') && hdrs.includes('This month (MTD)');
        });
        if (anchor) {
          let container = anchor.closest('.card, section, div');
          while (container && container.parentElement !== home) container = container.parentElement;
          if (container) container.insertAdjacentElement('afterend', tile);
          else home.insertBefore(tile, home.firstChild);
        } else {
          home.insertBefore(tile, home.firstChild);
        }
      } finally {
        setTimeout(() => { __spSelfMutating = Math.max(0, __spSelfMutating - 1); }, 100);
      }

      console.log('[sp'+VERSION+'] Blinkit homepage tile rendered');
    } catch(e) { console.error('[sp'+VERSION+'] renderDcluttrHomepageTile err', e); }
  }

  // V49: Full Blinkit page rebuild — hide stale sections, make Dcluttr panel the entire page content.
  // Keeps: page-head (title), blkPvsSStrip (Primary vs Secondary comparison), sync buttons.
  // Hides: everything else (old monthly breakdown tables, coverage snapshots, stale SKU table, outdated charts).
  function hideStaleBlinkitSections() {
    const pg = document.getElementById('page-blinkit');
    if (!pg) return;
    // IDs/classes/text-patterns to keep visible
    const KEEP_PATTERNS = [
      (el) => el.id === 'sp-dcluttr-live-panel',
      (el) => el.classList && el.classList.contains('page-head'),
      (el) => el.id === 'blkPvsSStrip',
      // Keep sync buttons container
      (el) => el.querySelector && el.querySelector('#btnZohoRefresh, [id*="SyncBtn"], [id*="syncBtn"]'),
    ];
    __spSelfMutating++;
    try {
      Array.from(pg.children).forEach(child => {
        const keep = KEEP_PATTERNS.some(fn => { try { return fn(child); } catch(e) { return false; } });
        if (!keep && child.dataset.sp49Hidden !== '1') {
          child.dataset.sp49Hidden = '1';
          child.style.display = 'none';
        } else if (keep && child.dataset.sp49Hidden === '1') {
          delete child.dataset.sp49Hidden;
          child.style.display = '';
        }
      });
    } finally {
      setTimeout(() => { __spSelfMutating = Math.max(0, __spSelfMutating - 1); }, 100);
    }
  }

  // V47: Build a new "Live from Dcluttr" panel at the top of page-blinkit so every seeded signal is visible.
  async function renderDcluttrLivePanel() {
    try {
      const pg = document.getElementById('page-blinkit');
      if (!pg) return;
      // V49: hide stale sections first (idempotent)
      hideStaleBlinkitSections();
      const hdrs = {apikey: SB_KEY, Authorization: 'Bearer '+SB_KEY};

      // Pull current-month snapshot from all 5 tables
      const mb = monthBounds();
      const curYM = mb.ym;
      // V56: pull legacy sales_blinkit for pre-Dcluttr (May-Jul '26) Secondary fallback
      const fetchLegacyBlinkit = async () => {
        let all = [];
        let offset = 0;
        for (let i = 0; i < 20; i++) {
          const r = await fetch(SB_URL+'sales_blinkit?select=date,total_sales&date=lt.2026-08-01&order=date.asc&limit=1000&offset='+offset, {headers:hdrs});
          const batch = await r.json();
          if (!Array.isArray(batch) || batch.length === 0) break;
          all = all.concat(batch);
          if (batch.length < 1000) break;
          offset += 1000;
        }
        return all;
      };

      const [date_rows, sku_rows, city_rows, ads_rows, wh_rows, inv_rows, cn_rows, legacy_sb_rows] = await Promise.all([
        fetch(SB_URL+'dcluttr_blinkit_date?select=*&order=date.desc&limit=400', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_sku?select=*&month=eq.'+curYM+'&order=sales_mrp.desc&limit=50', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_city?select=*&month=eq.'+curYM+'&order=sales_mrp.desc&limit=30', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_ads?select=*&order=month.desc&limit=12', {headers:hdrs}).then(r=>r.json()),
        fetch(SB_URL+'dcluttr_blinkit_warehouse?select=*&order=snapshot_date.desc&limit=1', {headers:hdrs}).then(r=>r.json()),
        // V50: Primary (Zoho invoices to Blinkit)
        fetch(SB_URL+'zoho_invoices?select=date,total&customer_name=eq.BLINK COMMERCE PRIVATE LIMITED (MH)&limit=1000', {headers:hdrs}).then(r=>r.json()).catch(()=>[]),
        fetch(SB_URL+'zoho_credit_notes?select=date,total&customer_name=eq.BLINK COMMERCE PRIVATE LIMITED (MH)&limit=200', {headers:hdrs}).then(r=>r.json()).catch(()=>[]),
        // V56: legacy sales_blinkit for pre-Aug Secondary fallback
        fetchLegacyBlinkit().catch(()=>[])
      ]);

      // If SKU/city month=current returned empty (early in the month before daily sku refresh), fall back to last month
      let skuMonthLabel = curYM;
      let effectiveSkuRows = sku_rows;
      let effectiveCityRows = city_rows;
      if ((!Array.isArray(sku_rows) || sku_rows.length === 0) && (!Array.isArray(city_rows) || city_rows.length === 0)) {
        const pmb = prevMonthBounds(mb);
        const prevYM = pmb.y + '-' + String(pmb.m).padStart(2,'0');
        skuMonthLabel = prevYM;
        const [sku2, city2] = await Promise.all([
          fetch(SB_URL+'dcluttr_blinkit_sku?select=*&month=eq.'+prevYM+'&order=sales_mrp.desc&limit=50', {headers:hdrs}).then(r=>r.json()),
          fetch(SB_URL+'dcluttr_blinkit_city?select=*&month=eq.'+prevYM+'&order=sales_mrp.desc&limit=30', {headers:hdrs}).then(r=>r.json())
        ]);
        effectiveSkuRows = Array.isArray(sku2) ? sku2 : [];
        effectiveCityRows = Array.isArray(city2) ? city2 : [];
      }

      // Monthly roll-ups from date_rows
      const monthAgg = {};
      (Array.isArray(date_rows) ? date_rows : []).forEach(r => {
        const ym = String(r.date).slice(0,7);
        if (!monthAgg[ym]) monthAgg[ym] = {sales: 0, units: 0, days: 0, osa_sum: 0, osa_days: 0};
        monthAgg[ym].sales += Number(r.sales_mrp||0);
        monthAgg[ym].units += Number(r.qty_sold||0);
        monthAgg[ym].days += 1;
        if (r.wt_osa_pct != null && Number(r.wt_osa_pct) > 0) {
          monthAgg[ym].osa_sum += Number(r.wt_osa_pct);
          monthAgg[ym].osa_days += 1;
        }
      });
      const cur = monthAgg[curYM] || {sales:0, units:0, days:0, osa_sum:0, osa_days:0};
      const pmb = prevMonthBounds(mb);
      const prevYM = pmb.y + '-' + String(pmb.m).padStart(2,'0');
      const prev = monthAgg[prevYM] || {sales:0, units:0, days:0, osa_sum:0, osa_days:0};
      const avgOsaCur = cur.osa_days > 0 ? (cur.osa_sum/cur.osa_days).toFixed(1) : '—';
      const avgOsaPrev = prev.osa_days > 0 ? (prev.osa_sum/prev.osa_days).toFixed(1) : '—';
      const latestDay = (Array.isArray(date_rows) && date_rows[0]) ? date_rows[0] : null;
      const latestRefresh = latestDay ? String(latestDay.date) : '—';

      const warehouse = Array.isArray(wh_rows) && wh_rows[0] ? wh_rows[0] : null;
      const doi = (warehouse && warehouse.sales_last_30d && warehouse.sales_last_30d > 0) ? Math.round(warehouse.total_sellable_qty / (warehouse.sales_last_30d/30)) : null;

      // SKU alerts: top-5 by sales with OSA < 20%
      const topSkus = (Array.isArray(effectiveSkuRows) ? effectiveSkuRows : []).slice(0,10);
      const osaAlerts = topSkus.filter(s => Number(s.avg_osa_pct||0) < 20 && Number(s.sales_mrp||0) > 10000).length;
      const noPoAlerts = topSkus.filter(s => Number(s.open_po_qty||0) === 0 && Number(s.avg_osa_pct||0) < 30).length;

      // Build panel HTML (self-contained, inline styles for isolation)
      const panel = document.createElement('section');
      panel.id = 'sp-dcluttr-live-panel';
      panel.style.cssText = 'margin:16px 0 24px 0; padding:0; border:1px solid #d1d5db; border-radius:8px; background:#fafafa; overflow:hidden;';

      const monthLabelFull = (ym) => {
        if (!ym || !ym.match) return ym;
        const m = ym.match(/^(\d{4})-(\d{2})$/);
        if (!m) return ym;
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        return months[parseInt(m[2],10)-1] + " '" + m[1].slice(2);
      };

      const sanit = s => String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

      let html = '';
      html += '<div style="padding:12px 16px; background:#1f2937; color:#f9fafb; display:flex; justify-content:space-between; align-items:center; font-weight:600;">';
      html += '<span>📊 Live from Dcluttr — Blinkit brand analytics</span>';
      html += '<span style="font-size:12px; opacity:0.75;">Last data point: '+sanit(latestRefresh)+' · Source: mcp.dcluttr.ai brand 1833</span>';
      html += '</div>';

      // KPI strip
      html += '<div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:1px; background:#d1d5db;">';
      const kpi = (label, val, sub) => `<div style="background:#fff; padding:10px 12px;"><div style="font-size:11px; color:#6b7280; text-transform:uppercase; letter-spacing:0.05em;">${label}</div><div style="font-size:18px; font-weight:700; color:#111827; margin-top:4px;">${sanit(val)}</div>${sub?'<div style="font-size:11px; color:#6b7280; margin-top:2px;">'+sanit(sub)+'</div>':''}</div>`;
      html += kpi(monthLabelFull(curYM)+' MTD sales', '₹'+Math.round(cur.sales).toLocaleString('en-IN'), cur.units+' units · '+cur.days+' days');
      html += kpi(monthLabelFull(prevYM)+' sales', '₹'+Math.round(prev.sales).toLocaleString('en-IN'), prev.units+' units');
      html += kpi('Avg OSA % '+monthLabelFull(curYM), avgOsaCur+'%', 'prev '+avgOsaPrev+'%');
      html += kpi('Active SKUs', (latestDay && latestDay.assortment) ? latestDay.assortment : '—', 'Dcluttr assortment');
      if (warehouse) {
        html += kpi('Darkstore stock', warehouse.total_sellable_qty ? Number(warehouse.total_sellable_qty).toLocaleString('en-IN')+' u' : '—', (warehouse.darkstore_qty||0)+' FE · '+(warehouse.incoming_scheduled_qty||0)+' incoming');
        html += kpi('Days of inventory', doi ? doi+'d' : '—', 'at 30d run-rate');
      }
      html += kpi('OSA alerts', osaAlerts+'', '<20% on top-5 SKUs');
      html += kpi('No-PO alerts', noPoAlerts+'', 'needs reorder');
      html += '</div>';

      // V49: inline SVG line charts for daily sales + OSA trend (last 60 days)
      const chartDays = (Array.isArray(date_rows) ? date_rows : []).slice().sort((a,b) => String(a.date).localeCompare(String(b.date)));
      const last60 = chartDays.slice(-60);
      const svgLine = (values, labels, color, title, yFormat) => {
        if (!values.length) return '<div style="padding:16px; color:#6b7280; font-size:12px;">No data</div>';
        const W = 760, H = 180, PAD_L = 55, PAD_R = 10, PAD_T = 20, PAD_B = 28;
        const maxV = Math.max(...values, 1);
        const minV = 0;
        const xStep = (W - PAD_L - PAD_R) / Math.max(values.length - 1, 1);
        const yScale = v => H - PAD_B - ((v - minV) / (maxV - minV)) * (H - PAD_T - PAD_B);
        const pts = values.map((v,i) => (PAD_L + i*xStep) + ',' + yScale(v)).join(' ');
        const areaPts = (PAD_L) + ',' + (H-PAD_B) + ' ' + pts + ' ' + (PAD_L + (values.length-1)*xStep) + ',' + (H-PAD_B);
        // Y axis gridlines + labels
        let gridlines = '';
        for (let i = 0; i <= 4; i++) {
          const y = PAD_T + (H - PAD_T - PAD_B) * (i/4);
          const val = maxV - (maxV - minV) * (i/4);
          gridlines += '<line x1="'+PAD_L+'" y1="'+y+'" x2="'+(W-PAD_R)+'" y2="'+y+'" stroke="#e5e7eb" stroke-dasharray="2,3"/>';
          gridlines += '<text x="'+(PAD_L-6)+'" y="'+(y+4)+'" text-anchor="end" font-size="10" fill="#6b7280">'+yFormat(val)+'</text>';
        }
        // X axis labels (every ~10 points)
        let xLabels = '';
        const labelEvery = Math.ceil(values.length / 6);
        for (let i = 0; i < values.length; i += labelEvery) {
          const x = PAD_L + i*xStep;
          xLabels += '<text x="'+x+'" y="'+(H-10)+'" text-anchor="middle" font-size="10" fill="#6b7280">'+labels[i]+'</text>';
        }
        return '<svg viewBox="0 0 '+W+' '+H+'" style="width:100%; height:'+H+'px; background:#fff;" preserveAspectRatio="none">'
          + '<polygon points="'+areaPts+'" fill="'+color+'" fill-opacity="0.12"/>'
          + '<polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="2"/>'
          + gridlines + xLabels + '</svg>';
      };
      const salesVals = last60.map(r => Number(r.sales_mrp||0));
      const osaVals = last60.map(r => Number(r.wt_osa_pct||0));
      const dateLabels = last60.map(r => {
        const m = String(r.date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return '';
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        return months[parseInt(m[2],10)-1]+' '+parseInt(m[3],10);
      });
      const fmtInr = v => v >= 100000 ? '₹'+(v/100000).toFixed(1)+'L' : (v >= 1000 ? '₹'+(v/1000).toFixed(0)+'K' : '₹'+Math.round(v));
      const fmtPct = v => v.toFixed(0)+'%';

      html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; padding:16px; background:#fafafa;">';
      html += '<div><div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">Daily sales (last '+last60.length+' days)</div>'
        + '<div style="background:#fff; border:1px solid #e5e7eb; border-radius:4px; padding:4px;">'
        + svgLine(salesVals, dateLabels, '#2563eb', 'Daily sales', fmtInr)
        + '</div></div>';
      html += '<div><div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">Weighted OSA % (last '+last60.length+' days)</div>'
        + '<div style="background:#fff; border:1px solid #e5e7eb; border-radius:4px; padding:4px;">'
        + svgLine(osaVals, dateLabels, '#16a34a', 'OSA %', fmtPct)
        + '</div></div>';
      html += '</div>';

      // V49: monthly rollup table combining date + ads
      const adsByMonth = {};
      (Array.isArray(ads_rows)?ads_rows:[]).forEach(a => { adsByMonth[a.month] = a; });
      const monthKeys = Object.keys(monthAgg).sort().reverse();
      html += '<div style="padding:0 16px 16px 16px; background:#fafafa;">';
      html += '<div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">Monthly rollup — sales, ads, OSA</div>';
      html += '<table style="width:100%; border-collapse:collapse; font-size:12px; background:#fff; border:1px solid #e5e7eb;">';
      html += '<thead style="background:#f3f4f6;"><tr>';
      ['Month','Sales (MRP)','Units','Avg OSA','Ad spend','Ad sales','ROAS','TACoS','AOV'].forEach(h => html += '<th style="padding:6px 8px; text-align:left; border-bottom:1px solid #e5e7eb; font-weight:600;">'+h+'</th>');
      html += '</tr></thead><tbody>';
      monthKeys.forEach(ym => {
        const mrec = monthAgg[ym];
        const arec = adsByMonth[ym] || {};
        const avgOsa = mrec.osa_days > 0 ? (mrec.osa_sum/mrec.osa_days) : null;
        const sales = mrec.sales;
        const adSpend = Number(arec.ad_spend||0);
        const adSales = Number(arec.ad_sales||0);
        const roas = Number(arec.roi||0);
        const tacos = sales > 0 ? (adSpend/sales)*100 : 0;
        const aov = mrec.units > 0 ? sales/mrec.units : 0;
        const roasColor = roas < 1.5 && roas > 0 ? '#dc2626' : roas < 2.5 && roas > 0 ? '#d97706' : roas >= 2.5 ? '#16a34a' : '#6b7280';
        html += '<tr>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; font-weight:600;">'+sanit(monthLabelFull(ym))+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+fmtInr(sales)+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+mrec.units+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(avgOsa!==null?avgOsa.toFixed(1)+'%':'—')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(adSpend>0?fmtInr(adSpend):'—')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(adSales>0?fmtInr(adSales):'—')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right; color:'+roasColor+'; font-weight:600;">'+(roas>0?roas.toFixed(2):'—')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(tacos>0?tacos.toFixed(1)+'%':'—')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(aov>0?fmtInr(aov):'—')+'</td>';
        html += '</tr>';
      });
      html += '</tbody></table></div>';

      // V50: Historical Primary vs Secondary (bucket invoices + credit notes by month)
      const primMonthly = {};
      (Array.isArray(inv_rows) ? inv_rows : []).forEach(i => {
        const ym = String(i.date||'').slice(0,7);
        if (!ym) return;
        primMonthly[ym] = (primMonthly[ym]||0) + Number(i.total||0);
      });
      (Array.isArray(cn_rows) ? cn_rows : []).forEach(c => {
        const ym = String(c.date||'').slice(0,7);
        if (!ym) return;
        primMonthly[ym] = (primMonthly[ym]||0) - Number(c.total||0);
      });
      // V56: bucket legacy sales_blinkit (May-Jul '26) for Secondary fallback
      const legacySecMonthly = {};
      (Array.isArray(legacy_sb_rows) ? legacy_sb_rows : []).forEach(row => {
        const ym = String(row.date||'').slice(0,7);
        if (!ym) return;
        legacySecMonthly[ym] = (legacySecMonthly[ym]||0) + Number(row.total_sales||0);
      });
      // Helper: Secondary value for a month = Dcluttr if available, else legacy sales_blinkit
      const secValue = ym => {
        const d = (monthAgg[ym]||{sales:0}).sales;
        if (d > 0) return d;
        return legacySecMonthly[ym] || 0;
      };
      // Also note which source each uses (for legend hint on bars)
      const secSource = ym => {
        if ((monthAgg[ym]||{sales:0}).sales > 0) return 'dcluttr';
        if ((legacySecMonthly[ym]||0) > 0) return 'legacy';
        return null;
      };

      // All months ascending (chronological left-to-right)
      const allMonthsAsc = Array.from(new Set([...Object.keys(primMonthly), ...Object.keys(monthAgg), ...Object.keys(legacySecMonthly)])).sort();

      // V55: two separate single-series bar charts, each with its own scale and big number labels on every bar.
      const buildChart = (title, legend, color, months, valueFn) => {
        const vals = months.map(valueFn);
        const maxV = Math.max(...vals.map(v => Math.max(0, v)), 1);
        const CW = 560, CH = 280, CP_L = 55, CP_R = 15, CP_T = 30, CP_B = 50;
        const bandWidth = (CW - CP_L - CP_R) / Math.max(months.length, 1);
        const barWidth = Math.min(36, bandWidth * 0.7);
        const yScale = v => CH - CP_B - (Math.max(0, v) / maxV) * (CH - CP_T - CP_B);

        let svg = '<svg viewBox="0 0 '+CW+' '+CH+'" style="width:100%; height:'+CH+'px; background:#fff;" preserveAspectRatio="none">';
        // Y gridlines + labels
        for (let i = 0; i <= 4; i++) {
          const y = CP_T + (CH - CP_T - CP_B) * (i/4);
          const val = maxV * (1 - i/4);
          svg += '<line x1="'+CP_L+'" y1="'+y+'" x2="'+(CW-CP_R)+'" y2="'+y+'" stroke="#e5e7eb" stroke-dasharray="2,3"/>';
          svg += '<text x="'+(CP_L-6)+'" y="'+(y+4)+'" text-anchor="end" font-size="10" fill="#6b7280">'+fmtInr(val)+'</text>';
        }
        months.forEach((ym, idx) => {
          const v = valueFn(ym);
          const bandX = CP_L + idx*bandWidth + bandWidth/2;
          if (v > 0) {
            const bY = yScale(v);
            svg += '<rect x="'+(bandX - barWidth/2)+'" y="'+bY+'" width="'+barWidth+'" height="'+(CH - CP_B - bY)+'" fill="'+color+'" rx="2"/>';
            // Big number label on top of the bar
            svg += '<text x="'+bandX+'" y="'+(bY - 6)+'" text-anchor="middle" font-size="11" fill="'+color+'" font-weight="700">'+fmtInr(v)+'</text>';
          } else if (v < 0) {
            // Credit-note-only month: small dot + label
            svg += '<circle cx="'+bandX+'" cy="'+(CH - CP_B)+'" r="3" fill="#dc2626"/>';
            svg += '<text x="'+bandX+'" y="'+(CH - CP_B - 6)+'" text-anchor="middle" font-size="10" fill="#dc2626" font-weight="600">-'+fmtInr(-v)+'</text>';
          } else {
            // No data: show faint dash on baseline
            svg += '<text x="'+bandX+'" y="'+(CH - CP_B - 4)+'" text-anchor="middle" font-size="12" fill="#d1d5db">—</text>';
          }
          // Month label on X axis
          svg += '<text x="'+bandX+'" y="'+(CH - CP_B + 15)+'" text-anchor="middle" font-size="10" fill="#374151" font-weight="600">'+monthLabelFull(ym)+'</text>';
        });
        svg += '<line x1="'+CP_L+'" y1="'+(CH-CP_B)+'" x2="'+(CW-CP_R)+'" y2="'+(CH-CP_B)+'" stroke="#374151" stroke-width="1"/>';
        svg += '</svg>';

        return '<div style="background:#fff; border:1px solid #e5e7eb; border-radius:6px; padding:12px;">'
          + '<div style="font-weight:600; font-size:13px; color:#374151; margin-bottom:4px;">'+title+'</div>'
          + '<div style="font-size:11px; color:#6b7280; margin-bottom:8px;">'+legend+'</div>'
          + svg + '</div>';
      };

      html += '<div style="padding:16px; background:#fafafa;">';
      html += '<div style="font-weight:600; font-size:13px; color:#374151; margin-bottom:12px;">Primary vs Secondary — historical</div>';
      html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">';
      html += buildChart(
        '🟦 Primary · Curio → Blinkit warehouse',
        'Zoho invoices to BLINK COMMERCE PRIVATE LIMITED, net of credit notes',
        '#2563eb',
        allMonthsAsc,
        ym => primMonthly[ym] || 0
      );
      html += buildChart(
        '🟩 Secondary · Blinkit → customer',
        'Aug \'26 → now: Dcluttr (delivered-track). May-Jul \'26: legacy sales_blinkit (gross orders)',
        '#16a34a',
        allMonthsAsc,
        ym => secValue(ym)
      );
      html += '</div>';

      // Sell-through summary strip below charts (for months where both exist)
      const bothMonths = allMonthsAsc.filter(ym => (primMonthly[ym]||0) > 0 && secValue(ym) > 0);
      if (bothMonths.length > 0) {
        html += '<div style="margin-top:12px; background:#fff; border:1px solid #e5e7eb; border-radius:6px; padding:10px 12px;">';
        html += '<div style="font-size:11px; color:#6b7280; text-transform:uppercase; letter-spacing:0.05em; margin-bottom:6px;">Sell-through (where both exist)</div>';
        html += '<div style="display:flex; flex-wrap:wrap; gap:16px; font-size:12px;">';
        bothMonths.forEach(ym => {
          const prim = primMonthly[ym];
          const sec = secValue(ym);
          const st = sec/prim*100;
          const stColor = st >= 90 ? '#16a34a' : st >= 70 ? '#111827' : st >= 40 ? '#d97706' : '#dc2626';
          const srcTag = secSource(ym) === 'legacy' ? ' <span style="color:#9ca3af; font-size:10px;">(legacy)</span>' : '';
          html += '<div><span style="color:#6b7280; font-size:11px;">'+sanit(monthLabelFull(ym))+'</span> '
            + '<span style="font-weight:700; color:'+stColor+'; margin-left:4px;">'+st.toFixed(0)+'%</span> '
            + '<span style="color:#9ca3af; font-size:11px;">('+fmtInr(sec)+' of '+fmtInr(prim)+')</span>'+srcTag+'</div>';
        });
        html += '</div></div>';
      }
      html += '</div>';

      // Two-column: SKU + City
      html += '<div style="display:grid; grid-template-columns:2fr 1fr; gap:16px; padding:16px; background:#fafafa;">';

      // SKU table
      html += '<div><div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">Top SKUs — '+monthLabelFull(skuMonthLabel)+' ('+topSkus.length+')</div>';
      html += '<table style="width:100%; border-collapse:collapse; font-size:12px; background:#fff; border:1px solid #e5e7eb;">';
      html += '<thead style="background:#f3f4f6;"><tr>';
      ['SKU','Sales','Units','OSA %','FE stock','Open PO'].forEach(h => html += '<th style="padding:6px 8px; text-align:left; border-bottom:1px solid #e5e7eb; font-weight:600;">'+h+'</th>');
      html += '</tr></thead><tbody>';
      topSkus.forEach(s => {
        const osaNum = Number(s.avg_osa_pct||0);
        const osaColor = osaNum < 10 ? '#dc2626' : osaNum < 25 ? '#d97706' : '#111827';
        const poNum = Number(s.open_po_qty||0);
        const poColor = poNum === 0 && osaNum < 30 ? '#dc2626' : '#6b7280';
        const nameShort = String(s.product_name||'').replace(/^Curio Lifestyle\s+/,'').slice(0,42);
        html += '<tr>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6;" title="'+sanit(s.product_name||'')+'">'+sanit(nameShort)+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">₹'+Number(s.sales_mrp||0).toLocaleString('en-IN')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(s.qty_sold||0)+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right; color:'+osaColor+'; font-weight:'+(osaNum<25?'600':'400')+';">'+osaNum.toFixed(1)+'%</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(s.frontend_inv||0)+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right; color:'+poColor+';">'+(poNum===0?'— ⚠':poNum)+'</td>';
        html += '</tr>';
      });
      html += '</tbody></table></div>';

      // City breakdown
      html += '<div><div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">City split — '+monthLabelFull(skuMonthLabel)+'</div>';
      html += '<table style="width:100%; border-collapse:collapse; font-size:12px; background:#fff; border:1px solid #e5e7eb;">';
      html += '<thead style="background:#f3f4f6;"><tr>';
      ['City','Sales','OSA %','Paid SoV'].forEach(h => html += '<th style="padding:6px 8px; text-align:left; border-bottom:1px solid #e5e7eb; font-weight:600;">'+h+'</th>');
      html += '</tr></thead><tbody>';
      (Array.isArray(effectiveCityRows)?effectiveCityRows:[]).forEach(c => {
        html += '<tr>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-transform:capitalize;">'+sanit(c.city||'')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">₹'+Number(c.sales_mrp||0).toLocaleString('en-IN')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(Number(c.wt_osa_pct||0)).toFixed(0)+'%</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(Number(c.ad_sov||0)*100).toFixed(1)+'%</td>';
        html += '</tr>';
      });
      html += '</tbody></table></div>';

      html += '</div>'; // end two-column

      // Ad ROAS table full-width
      html += '<div style="padding:0 16px 16px 16px; background:#fafafa;">';
      html += '<div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">Ad performance by month</div>';
      html += '<table style="width:100%; border-collapse:collapse; font-size:12px; background:#fff; border:1px solid #e5e7eb;">';
      html += '<thead style="background:#f3f4f6;"><tr>';
      ['Month','Ad spend','Ad sales','Total ROAS','Direct ROAS','Impressions','Clicks','CTR'].forEach(h => html += '<th style="padding:6px 8px; text-align:left; border-bottom:1px solid #e5e7eb; font-weight:600;">'+h+'</th>');
      html += '</tr></thead><tbody>';
      (Array.isArray(ads_rows)?ads_rows:[]).forEach(a => {
        const roas = Number(a.roi||0);
        const roasColor = roas < 1.5 ? '#dc2626' : roas < 2.5 ? '#d97706' : '#16a34a';
        html += '<tr>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6;">'+sanit(monthLabelFull(a.month))+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">₹'+Math.round(Number(a.ad_spend||0)).toLocaleString('en-IN')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">₹'+Math.round(Number(a.ad_sales||0)).toLocaleString('en-IN')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right; color:'+roasColor+'; font-weight:600;">'+roas.toFixed(2)+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+Number(a.direct_roas||0).toFixed(2)+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+Number(a.impressions||0).toLocaleString('en-IN')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+Number(a.clicks||0).toLocaleString('en-IN')+'</td>';
        html += '<td style="padding:5px 8px; border-bottom:1px solid #f3f4f6; text-align:right;">'+(Number(a.ctr||0)*100).toFixed(2)+'%</td>';
        html += '</tr>';
      });
      html += '</tbody></table></div>';

      // V49: Warehouse snapshot + reorder recommendations
      if (warehouse) {
        html += '<div style="padding:0 16px 16px 16px; background:#fafafa;">';
        html += '<div style="font-weight:600; font-size:13px; margin-bottom:8px; color:#374151;">Warehouse + reorder</div>';
        html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">';
        // Warehouse snapshot box
        html += '<div style="background:#fff; border:1px solid #e5e7eb; border-radius:4px; padding:12px;">';
        html += '<div style="font-size:11px; color:#6b7280; text-transform:uppercase; letter-spacing:0.05em; margin-bottom:8px;">Blinkit Seller Hub — as of '+sanit(warehouse.snapshot_date||'—')+'</div>';
        html += '<div style="display:grid; grid-template-columns:repeat(3,1fr); gap:8px; font-size:12px;">';
        const wh = [
          ['Sales 7d', (warehouse.sales_last_7d||0)+' u'],
          ['Sales 15d', (warehouse.sales_last_15d||0)+' u'],
          ['Sales 30d', (warehouse.sales_last_30d||0)+' u'],
          ['Sellable stock', (warehouse.total_sellable_qty||0).toLocaleString('en-IN')+' u'],
          ['Darkstore (FE)', (warehouse.darkstore_qty||0).toLocaleString('en-IN')+' u'],
          ['Incoming scheduled', (warehouse.incoming_scheduled_qty||0)+' u']
        ];
        wh.forEach(([k,v]) => html += '<div><div style="color:#6b7280; font-size:10px;">'+k+'</div><div style="font-weight:600;">'+v+'</div></div>');
        if (doi) {
          const doiColor = doi > 90 ? '#d97706' : doi < 20 ? '#dc2626' : '#16a34a';
          html += '<div style="grid-column: 1 / -1; margin-top:8px; padding-top:8px; border-top:1px solid #e5e7eb;"><span style="color:#6b7280;">Days of inventory: </span><span style="font-weight:600; color:'+doiColor+';">'+doi+'d</span> <span style="color:#6b7280; font-size:11px;">at current 30d run-rate ('+Math.round(warehouse.sales_last_30d/30)+' units/day)</span></div>';
        }
        html += '</div></div>';

        // Reorder recommendations box — SKUs with OSA<30% AND no open PO
        html += '<div style="background:#fff; border:1px solid #e5e7eb; border-radius:4px; padding:12px;">';
        html += '<div style="font-size:11px; color:#6b7280; text-transform:uppercase; letter-spacing:0.05em; margin-bottom:8px;">Reorder recommendations</div>';
        const reorderList = topSkus.filter(s => Number(s.avg_osa_pct||0) < 30 && Number(s.open_po_qty||0) === 0 && Number(s.sales_mrp||0) > 5000)
          .sort((a,b) => Number(a.avg_osa_pct||0) - Number(b.avg_osa_pct||0))
          .slice(0,8);
        if (reorderList.length === 0) {
          html += '<div style="color:#16a34a; font-size:12px;">✓ No urgent reorder gaps — all top SKUs either have healthy OSA or an open PO.</div>';
        } else {
          html += '<table style="width:100%; font-size:11px; border-collapse:collapse;"><tbody>';
          reorderList.forEach(s => {
            const osa = Number(s.avg_osa_pct||0);
            const nameShort = String(s.product_name||'').replace(/^Curio Lifestyle\s+/,'').slice(0,36);
            // Rough reorder qty = 60-day cover at current monthly velocity
            const monthlyUnits = Number(s.qty_sold||0);
            const reorderQty = monthlyUnits > 0 ? Math.max(100, Math.ceil(monthlyUnits * 2 / 50) * 50) : 100;
            html += '<tr>';
            html += '<td style="padding:4px 6px; border-bottom:1px solid #f3f4f6;" title="'+sanit(s.product_name||'')+'">'+sanit(nameShort)+'</td>';
            html += '<td style="padding:4px 6px; border-bottom:1px solid #f3f4f6; text-align:right; color:'+(osa<10?'#dc2626':'#d97706')+'; font-weight:600;">OSA '+osa.toFixed(1)+'%</td>';
            html += '<td style="padding:4px 6px; border-bottom:1px solid #f3f4f6; text-align:right;">~'+reorderQty+' u</td>';
            html += '</tr>';
          });
          html += '</tbody></table>';
          html += '<div style="font-size:10px; color:#6b7280; margin-top:8px;">Qty estimate = ~2 months cover at current velocity (min 100). Override based on buying-season judgment.</div>';
        }
        html += '</div>';

        html += '</div></div>'; // end grid + warehouse-reorder section
      }

      // V49: expand panel to be full-page content (no border/margin issues)
      panel.style.cssText = 'margin:0 0 16px 0; padding:0; border:1px solid #d1d5db; border-radius:8px; background:#fafafa; overflow:hidden;';

      // V52: short-circuit via data signature (raw-vs-normalized HTML compare was always failing)
      // V56: include legacy Secondary in sig
      const sig = JSON.stringify({
        latest: latestRefresh,
        curS: Math.round(cur.sales), curU: cur.units, curDays: cur.days, curOsa: avgOsaCur,
        prevS: Math.round(prev.sales), prevU: prev.units,
        skus: topSkus.map(s=>({n:s.blinkit_item_id, s:Math.round(Number(s.sales_mrp||0)), o:Math.round(Number(s.avg_osa_pct||0)*10)/10, po:s.open_po_qty})),
        cities: (Array.isArray(effectiveCityRows)?effectiveCityRows:[]).map(c=>({c:c.city, s:Math.round(Number(c.sales_mrp||0))})),
        ads: (Array.isArray(ads_rows)?ads_rows:[]).map(a=>({m:a.month, sp:Math.round(Number(a.ad_spend||0)), r:Math.round(Number(a.roi||0)*100)/100})),
        wh: warehouse ? {ss:warehouse.total_sellable_qty, d7:warehouse.sales_last_7d} : null,
        prim: Object.entries(primMonthly).map(([ym,v])=>({ym,v:Math.round(v)})),
        legSec: Object.entries(legacySecMonthly).map(([ym,v])=>({ym,v:Math.round(v)}))
      });
      const existing = document.getElementById('sp-dcluttr-live-panel');
      if (existing && existing.dataset.sp52Sig === sig) {
        return; // no change → no DOM mutation → no observer feedback
      }
      panel.dataset.sp52Sig = sig;

      panel.innerHTML = html;

      // V51: mark self-mutation so observer skips our own writes
      __spSelfMutating++;
      try {
        if (existing) existing.replaceWith(panel);
        else pg.insertBefore(panel, pg.firstChild);
      } finally {
        // Let mutations settle, then clear the flag
        setTimeout(() => { __spSelfMutating = Math.max(0, __spSelfMutating - 1); }, 100);
      }

      console.log('[sp'+VERSION+'] Dcluttr Live panel rendered: '+topSkus.length+' SKUs, '+(effectiveCityRows?.length||0)+' cities, '+(ads_rows?.length||0)+' ad months, '+last60.length+' chart days');
    } catch(e) { console.error('[sp'+VERSION+'] renderDcluttrLivePanel err', e); }
  }
  let pending = false;
  function schedule(){
    if (pending) return;
    pending = true;
    setTimeout(async ()=>{ pending=false; try { await runAll(); } catch(e){} }, 500);
  }
  schedule();
  new MutationObserver(() => schedule()).observe(document.body, {subtree:true, childList:true});
  setInterval(schedule, 120000);
})();
