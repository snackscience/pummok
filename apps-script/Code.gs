/**
 * 품목내역 메이커 — Gemini 중계서버
 *
 * 하는 일 : 웹페이지에서 보낸 견적서를 Gemini 에게 물어보고 답을 돌려줍니다.
 * 왜 필요한가 : API 키를 깃허브에 올리는 index.html 에 적으면 누구나 꺼내 쓸 수 있습니다.
 *              키는 이 스크립트의 '스크립트 속성'에만 두고, 페이지는 이 주소만 압니다.
 *
 * ── 설치 ──────────────────────────────────────────────
 * 1. script.google.com → 새 프로젝트 → 이 내용을 통째로 붙여넣기
 * 2. 왼쪽 톱니바퀴(프로젝트 설정) → 맨 아래 '스크립트 속성' → 속성 추가
 *      이름 : GEMINI_KEY      값 : aistudio.google.com/apikey 에서 받은 키
 * 3. 오른쪽 위 '배포' → '새 배포' → 유형 '웹 앱'
 *      실행 계정 : 나
 *      액세스 권한 : 모든 사용자
 * 4. 나온 주소(.../exec)를 복사해 index.html 의 AI_PROXY 에 붙여넣기
 * ─────────────────────────────────────────────────────
 */

var MODEL_FAST = 'gemini-3.5-flash-lite';  // 평소에 쓰는 모델 (무료 하루 500건)
var MODEL_GOOD = 'gemini-3.8-flash';       // 어려운 문서용 (무료 하루 20건)
var DAY_CAP    = 400;                      // 하루 최대 호출 수. 요금 폭탄 방지
var MAX_MB     = 12;                       // 받아 주는 파일 최대 크기

function doGet() {
  var has = !!PropertiesService.getScriptProperties().getProperty('GEMINI_KEY');
  return json_({ ok: has, msg: has ? '중계서버가 켜져 있습니다' : 'GEMINI_KEY 가 설정되지 않았습니다' });
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var props = PropertiesService.getScriptProperties();

    var key = props.getProperty('GEMINI_KEY');
    if (!key) return json_({ ok: false, error: '서버에 API 키가 설정되지 않았습니다' });

    if (body.ping) return json_({ ok: true, msg: '연결됨' });

    var used = bumpCount_(props);
    var cap = parseInt(props.getProperty('DAY_CAP') || DAY_CAP, 10);
    if (used > cap) return json_({ ok: false, error: '오늘 사용량을 다 썼습니다 (' + cap + '건). 내일 다시 됩니다' });

    if (body.data && body.data.length > MAX_MB * 1400000) {
      return json_({ ok: false, error: '파일이 너무 큽니다' });
    }

    var model = body.good
      ? (props.getProperty('MODEL_GOOD') || MODEL_GOOD)
      : (props.getProperty('MODEL_FAST') || MODEL_FAST);

    var out = callGemini_(key, model, body);
    out.used = used;
    return json_(out);

  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* ── Gemini 호출 ───────────────────────────────────── */
function callGemini_(key, model, body) {
  var parts = [{ text: String(body.prompt || '') }];
  if (body.text) parts.push({ text: String(body.text) });
  if (body.data && body.mime) parts.push({ inline_data: { mime_type: body.mime, data: body.data } });

  var payload = {
    contents: [{ role: 'user', parts: parts }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 8192,            // 생각하는 모델이라 넉넉히 줘야 답이 빈 채로 오지 않음
      responseMimeType: 'application/json',
      responseSchema: SCHEMA_,
      thinkingConfig: { thinkingLevel: /lite/.test(model) ? 'minimal' : 'low' }
    }
  };

  var res = fetchGemini_(key, model, payload);

  // 생각 수준 값을 모델이 안 받아 주면 그 설정만 빼고 한 번 더
  if (res.code === 400 && /thinking/i.test(res.text)) {
    delete payload.generationConfig.thinkingConfig;
    res = fetchGemini_(key, model, payload);
  }
  // 모델 이름이 바뀐 경우 최신 별칭으로 한 번 더
  if (res.code === 404 && model !== 'gemini-flash-latest') {
    model = 'gemini-flash-latest';
    res = fetchGemini_(key, model, payload);
  }

  // 구글 서버가 붐비면(503) 또는 너무 자주 부르면(429) — 잠깐 쉬었다 다시
  var tries = 0;
  while (busy_(res.code) && tries < 3) {
    Utilities.sleep(1500 * (tries + 1));
    res = fetchGemini_(key, model, payload);
    tries++;
  }
  // 그래도 붐비면 다른 모델로 바꿔 본다
  if (busy_(res.code)) {
    var alt = /lite/.test(model) ? MODEL_GOOD : MODEL_FAST;
    payload.generationConfig.thinkingConfig = { thinkingLevel: /lite/.test(alt) ? 'minimal' : 'low' };
    var r2 = fetchGemini_(key, alt, payload);
    if (r2.code === 400 && /thinking/i.test(r2.text)) {
      delete payload.generationConfig.thinkingConfig;
      r2 = fetchGemini_(key, alt, payload);
    }
    if (r2.code === 200) { model = alt; res = r2; }
  }

  if (res.code !== 200) {
    if (busy_(res.code)) {
      return { ok: false, error: '지금 구글 AI 가 붐빕니다. 잠시 뒤에 다시 해 보세요' };
    }
    var why = '';
    try { why = JSON.parse(res.text).error.message; } catch (e2) { why = res.text.slice(0, 200); }
    return { ok: false, error: 'Gemini 오류 ' + res.code + ' : ' + why };
  }

  var data = JSON.parse(res.text);
  var cand = data.candidates && data.candidates[0];
  var text = '';
  if (cand && cand.content && cand.content.parts) {
    cand.content.parts.forEach(function (p) {
      if (p.text && !p.thought) text += p.text;      // 생각 부분은 빼고 답만
    });
  }
  if (!text) return { ok: false, error: '답이 비어 있습니다 (' + ((cand && cand.finishReason) || '이유 없음') + ')' };

  return { ok: true, model: model, text: text };
}

function busy_(code) { return code === 503 || code === 429 || code === 500; }

function fetchGemini_(key, model, payload) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  var r = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  return { code: r.getResponseCode(), text: r.getContentText() };
}

/* ── 답의 모양 (이대로 돌려 달라고 못 박아 둠) ─────── */
var SCHEMA_ = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name:   { type: 'STRING' },
          spec:   { type: 'STRING' },
          unit:   { type: 'STRING' },
          qty:    { type: 'NUMBER' },
          price:  { type: 'NUMBER' },
          amount: { type: 'NUMBER' }
        },
        required: ['name', 'qty', 'price', 'amount']
      }
    },
    shipping: { type: 'NUMBER' },
    total:    { type: 'NUMBER' }
  },
  required: ['items']
};

/* ── 하루 사용량 세기 ─────────────────────────────── */
function bumpCount_(props) {
  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var lock = LockService.getScriptLock();
  try { lock.waitLock(5000); } catch (e) { return 1; }
  try {
    var saved = props.getProperty('COUNT_DAY');
    var n = (saved === today) ? parseInt(props.getProperty('COUNT_N') || '0', 10) : 0;
    n++;
    props.setProperties({ COUNT_DAY: today, COUNT_N: String(n) });
    return n;
  } finally {
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
                       .setMimeType(ContentService.MimeType.JSON);
}
