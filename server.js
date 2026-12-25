const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const XLSX = require('xlsx');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const CARDS_FILE = path.join(DATA_DIR, 'cards.json');
const CACHE_FILE = path.join(DATA_DIR, 'cache.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/static', express.static(path.join(__dirname, 'public')));

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function initializeCards() {
  if (!fs.existsSync(CARDS_FILE)) {
    // Tạo file rỗng nếu chưa tồn tại
    fs.writeFileSync(CARDS_FILE, JSON.stringify([], null, 2));
  }
}

function createStableCardId(card, index) {
  const wordPart = normalizeWord(card.word || card.Word || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'word';

  const levelPart = normalizeWord(card.level || 'N5').toUpperCase();
  return `card-${wordPart}-${levelPart}-${index}`;
}

function createCardReference(card, index) {
  const id = normalizeWord(card.id || '') || createStableCardId(card, index);

  const ref = {
    id,
    word: normalizeWord(card.word),
    phonetic: normalizeWord(card.phonetic),
    mean: normalizeWord(card.mean),
    level: normalizeWord(card.level).toUpperCase()
  };

  // Giữ lại field improved nếu có (dùng bởi improve-cards.js)
  if (card.improved === true) {
    ref.improved = true;
  }

  // Giữ lại field wordType nếu có (dùng bởi add-word-type.js)
  if (card.wordType) {
    ref.wordType = normalizeWord(card.wordType);
  }

  // Giữ lại field sinoVietnamese nếu có (dùng bởi add-sino-vietnamese.js)
  // null có nghĩa là đã xử lý nhưng không có âm HV — vẫn giữ để không retry
  if (card.sinoVietnamese !== undefined) {
    ref.sinoVietnamese = card.sinoVietnamese === null
      ? null
      : normalizeWord(card.sinoVietnamese);
  }

  return ref;
}

initializeCards();

function readCards() {
  try {
    const raw = fs.readFileSync(CARDS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }

    const normalized = parsed.map((card, index) => createCardReference(card, index));

    // Chỉ ghi lại nếu thực sự có card nào thay đổi (tránh xóa mất các field extra như improved)
    const shouldWrite = normalized.some((card, i) => {
      const orig = parsed[i];
      return card.id !== orig.id ||
        card.word !== orig.word ||
        card.phonetic !== orig.phonetic ||
        card.mean !== orig.mean ||
        card.level !== orig.level;
    });
    if (shouldWrite) {
      fs.writeFileSync(CARDS_FILE, JSON.stringify(normalized, null, 2));
    }

    return normalized;
  } catch (error) {
    console.error('Error reading cards.json:', error);
    return null;
  }
}

function normalizeWord(value) {
  return String(value || '').trim();
}

function getWordKey(word) {
  return normalizeWord(word).toLowerCase();
}

function dedupeImportedByWord(imported) {
  const byWord = new Map();
  let fileDuplicateCount = 0;

  imported.forEach((card) => {
    const key = getWordKey(card.word);
    if (byWord.has(key)) {
      fileDuplicateCount += 1;
    }
    byWord.set(key, card);
  });

  return {
    unique: [...byWord.values()],
    fileDuplicateCount
  };
}

function findImportConflicts(imported, existing) {
  const existingByWord = new Map(existing.map((card) => [getWordKey(card.word), card]));

  return imported
    .filter((card) => existingByWord.has(getWordKey(card.word)))
    .map((card) => ({
      imported: card,
      existing: existingByWord.get(getWordKey(card.word))
    }));
}

function mergeImportedCards(existing, imported, duplicateAction) {
  const { unique, fileDuplicateCount } = dedupeImportedByWord(imported);
  const conflicts = findImportConflicts(unique, existing);
  const conflictCount = conflicts.length;

  if (conflictCount && duplicateAction === 'ask') {
    return { type: 'conflict', conflicts, conflictCount, fileDuplicateCount };
  }

  if (duplicateAction === 'overwrite') {
    const next = [...existing];

    unique.forEach((card) => {
      const existingIndex = next.findIndex((item) => getWordKey(item.word) === getWordKey(card.word));
      if (existingIndex >= 0) {
        next[existingIndex] = {
          ...next[existingIndex],
          word: card.word,
          phonetic: card.phonetic,
          mean: card.mean,
          level: card.level
        };
      } else {
        next.push(card);
      }
    });

    return {
      type: 'success',
      cards: next,
      imported: unique.length,
      overwritten: conflictCount,
      skipped: 0,
      fileDuplicateCount
    };
  }

  if (duplicateAction === 'skip') {
    const existingWords = new Set(existing.map((card) => getWordKey(card.word)));
    const toAdd = unique.filter((card) => !existingWords.has(getWordKey(card.word)));
    const merged = [...existing, ...toAdd];

    return {
      type: 'success',
      cards: merged,
      imported: toAdd.length,
      overwritten: 0,
      skipped: conflictCount,
      fileDuplicateCount
    };
  }

  if (conflictCount) {
    return { type: 'conflict', conflicts, conflictCount, fileDuplicateCount };
  }

  const merged = [...existing, ...unique];
  return {
    type: 'success',
    cards: merged,
    imported: unique.length,
    overwritten: 0,
    skipped: 0,
    fileDuplicateCount
  };
}

function cleanupUploadedFile(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function parseExcelFile(filePath, defaultLevel = 'N5') {
  const workbook = XLSX.readFile(filePath);
  const sheetName = workbook.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });

  const imported = [];

  rows.forEach((row, index) => {
    const word = normalizeWord(row.word || row.Word || row['word']);
    const phonetic = normalizeWord(row.phonetic || row.Phonetic || row['phonetic']);
    const mean = normalizeWord(row.mean || row.meaning || row.Mean || row['mean']);
    const rawLevel = normalizeWord(row.level || row.Level || row['level'] || defaultLevel);
    const level = rawLevel.toUpperCase().replace(/JLPT/i, '').trim() || defaultLevel.toUpperCase();

    if (word && phonetic && mean) {
      const card = {
        word,
        phonetic,
        mean,
        level
      };

      imported.push(createCardReference(card, index));
    }
  });

  return imported;
}

function parseExcelFiles(fileEntries, defaultLevel = 'N5') {
  const imported = [];
  const fileErrors = [];

  fileEntries.forEach(({ path: filePath, originalname }) => {
    try {
      const rows = parseExcelFile(filePath, defaultLevel);
      if (!rows.length) {
        fileErrors.push({ file: originalname, message: 'Không có dữ liệu hợp lệ.' });
        return;
      }
      imported.push(...rows);
    } catch (error) {
      fileErrors.push({ file: originalname, message: 'Không đọc được file.' });
    }
  });

  return { imported, fileErrors };
}

function cleanupUploadedFiles(filePaths) {
  filePaths.forEach((filePath) => cleanupUploadedFile(filePath));
}

app.get('/api/cards', (req, res) => {
  const cards = readCards();
  res.json({ cards });
});

app.get('/api/levels', (req, res) => {
  const cards = readCards();
  const levels = [...new Set(cards.map(card => card.level))].sort();
  res.json({ levels });
});

app.put('/api/cards/:id', (req, res) => {
  const id = req.params.id;
  const payload = req.body || {};

  const word = normalizeWord(payload.word);
  const phonetic = normalizeWord(payload.phonetic);
  const mean = normalizeWord(payload.mean);
  const level = normalizeWord(payload.level || 'N5').toUpperCase();

  if (!word || !phonetic || !mean || !level) {
    return res.status(400).json({ message: 'Thiếu dữ liệu từ cần cập nhật.' });
  }

  const cards = readCards();
  const cardIndex = cards.findIndex((card) => String(card.id) === String(id));

  if (cardIndex === -1) {
    return res.status(404).json({ message: 'Không tìm thấy từ để cập nhật.' });
  }

  cards[cardIndex] = {
    ...cards[cardIndex],
    word,
    phonetic,
    mean,
    level
  };

  fs.writeFileSync(CARDS_FILE, JSON.stringify(cards, null, 2));
  res.json({ message: 'Cập nhật từ thành công', card: cards[cardIndex] });
});

app.delete('/api/cards/:id', (req, res) => {
  const id = req.params.id;
  const cards = readCards();
  const nextCards = cards.filter((card) => String(card.id) !== String(id));

  if (nextCards.length === cards.length) {
    return res.status(404).json({ message: 'Không tìm thấy từ để xóa.' });
  }

  fs.writeFileSync(CARDS_FILE, JSON.stringify(nextCards, null, 2));
  res.json({ message: 'Xóa từ thành công', deletedId: id, total: nextCards.length });
});

app.post('/api/import', multer({ dest: UPLOADS_DIR }).array('excelFile', 50), (req, res) => {
  const files = req.files || [];
  if (!files.length) {
    return res.status(400).json({ message: 'Vui lòng chọn ít nhất một file Excel.' });
  }

  const filePaths = files.map((file) => file.path);
  const requestedLevel = normalizeWord(req.body.level || 'N5').toUpperCase() || 'N5';
  const duplicateAction = normalizeWord(req.body.duplicateAction || 'ask').toLowerCase() || 'ask';

  try {
    const { imported, fileErrors } = parseExcelFiles(
      files.map((file) => ({ path: file.path, originalname: file.originalname })),
      requestedLevel
    );

    if (!imported.length) {
      cleanupUploadedFiles(filePaths);
      return res.status(400).json({
        message: 'Không có dữ liệu hợp lệ trong các file đã chọn.',
        fileCount: files.length,
        fileErrors
      });
    }

    const existing = readCards();
    const result = mergeImportedCards(existing, imported, duplicateAction);

    if (result.type === 'conflict') {
      cleanupUploadedFiles(filePaths);
      return res.status(409).json({
        message: 'Có từ đã tồn tại trong dữ liệu hiện có.',
        duplicates: result.conflicts.map((item) => item.imported),
        conflicts: result.conflicts,
        conflictCount: result.conflictCount,
        fileDuplicateCount: result.fileDuplicateCount,
        fileCount: files.length,
        fileErrors
      });
    }

    fs.writeFileSync(CARDS_FILE, JSON.stringify(result.cards, null, 2));
    cleanupUploadedFiles(filePaths);

    const response = {
      message: result.skipped ? 'Bỏ qua các từ đã tồn tại' : 'Nhập dữ liệu thành công',
      imported: result.imported,
      total: result.cards.length,
      skipped: result.skipped,
      overwritten: result.overwritten,
      fileDuplicateCount: result.fileDuplicateCount,
      fileCount: files.length,
      fileErrors
    };

    res.json(response);
  } catch (error) {
    cleanupUploadedFiles(filePaths);
    console.error(error);
    res.status(400).json({ message: 'Không thể đọc một hoặc nhiều file Excel. Cần cột: word, phonetic, mean.' });
  }
});

// ─── Kanji similarity (cache-only, không cần Python server) ──────────────────

let kanjiCache = null;

function loadKanjiCache() {
  if (kanjiCache !== null) return kanjiCache;
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      kanjiCache = {};
      return kanjiCache;
    }
    kanjiCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch (e) {
    console.error('Không đọc được cache.json:', e.message);
    kanjiCache = {};
  }
  return kanjiCache;
}

// Xóa cache in-memory khi file thay đổi (script build-kanji-cache.js có thể update)
fs.watchFile(CACHE_FILE, { interval: 5000 }, () => {
  kanjiCache = null;
});

app.get('/api/kanji-health', (req, res) => {
  const cache = loadKanjiCache();
  res.json({
    available: true,
    status: 'ok',
    mode: 'cache-only',
    cache_count: Object.keys(cache).length
  });
});

app.post('/api/similar-kanji', (req, res) => {
  const payload = req.body || {};
  const query = String(payload.kanji || '').trim();
  const count = Math.max(0, parseInt(payload.count, 10) || 3);

  if (!query) {
    return res.status(400).json({ message: 'Thiếu tham số kanji.' });
  }
  if (query.length !== 1) {
    return res.status(400).json({ message: 'Kanji phải là một ký tự.' });
  }

  const cache = loadKanjiCache();
  const all = cache[query] || [];

  // Lấy ngẫu nhiên `count` phần tử từ danh sách cache
  const pool = [...all];
  const sample = [];
  while (sample.length < count && pool.length > 0) {
    const idx = Math.floor(Math.random() * pool.length);
    sample.push(pool.splice(idx, 1)[0]);
  }

  res.json({
    kanji: query,
    count: sample.length,
    similar: sample,
    cached: query in cache,
    mode: 'cache-only'
  });
});

// ─── Routes ──────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/quiz', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'quiz.html'));
});

app.get('/data', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'data.html'));
});

// ─── Gemini Chat (SSE streaming) ─────────────────────────────────────────────

// Load .env nếu chưa được load (dự phòng khi không dùng dotenv)
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  fs.readFileSync(envPath, 'utf8').split('\n').forEach((line) => {
    const m = line.match(/^([^#=\s][^=]*)=(.*)/);
    if (m && !process.env[m[1].trim()]) {
      process.env[m[1].trim()] = m[2].trim();
    }
  });
})();

const GEMINI_API_KEY   = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL_CHAT = process.env.GEMINI_MODEL || 'gemini-2.0-flash-lite';
const GEMINI_STREAM_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_CHAT}:streamGenerateContent?alt=sse&key=${GEMINI_API_KEY}`;

// Các chế độ hỗ trợ
const CHAT_MODES = {
  quick: {
    label: 'Nhanh',
    system: 'Trả lời ngắn gọn trong 2-3 câu. Không dùng markdown phức tạp.'
  },
  normal: {
    label: 'Bình thường',
    system: 'Trả lời rõ ràng, đầy đủ nhưng súc tích. Dùng danh sách nếu cần.'
  },
  detailed: {
    label: 'Chi tiết',
    system: 'Trả lời toàn diện: phân tích cấu trúc từ, các nghĩa khác nhau, ví dụ câu, từ liên quan, cách dùng nâng cao, ghi chú văn hóa nếu có.'
  }
};

function buildChatPrompt(card, question, mode) {
  const modeConfig = CHAT_MODES[mode] || CHAT_MODES.normal;
  const wordType = card.wordType ? ` (${card.wordType})` : '';

  return {
    systemInstruction: {
      parts: [{
        text: `Bạn là trợ lý học tiếng Nhật chuyên nghiệp, hỗ trợ người Việt học JLPT. ${modeConfig.system} Trả lời bằng tiếng Việt, giữ nguyên từ tiếng Nhật khi cần.`
      }]
    },
    contents: [{
      role: 'user',
      parts: [{
        text: `Từ đang học:\n• Từ: ${card.word}${wordType}\n• Phiên âm: ${card.phonetic}\n• Nghĩa: ${card.mean}\n• Cấp độ: JLPT ${card.level}\n\nCâu hỏi: ${question}`
      }]
    }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: mode === 'detailed' ? 1024 : mode === 'quick' ? 256 : 512
    }
  };
}

app.post('/api/chat', async (req, res) => {
  const { card, question, mode } = req.body || {};

  if (!card || !question || !question.trim()) {
    return res.status(400).json({ message: 'Thiếu card hoặc câu hỏi.' });
  }

  if (!GEMINI_API_KEY) {
    return res.status(503).json({ message: 'Chưa cấu hình GEMINI_API_KEY trong .env' });
  }

  const safeMode = CHAT_MODES[mode] ? mode : 'normal';
  const payload  = buildChatPrompt(card, question.trim(), safeMode);

  // Thiết lập SSE
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  try {
    const geminiRes = await fetch(GEMINI_STREAM_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000)
    });

    if (!geminiRes.ok) {
      const errText = await geminiRes.text();
      res.write(`data: ${JSON.stringify({ error: `Gemini lỗi ${geminiRes.status}` })}\n\n`);
      res.end();
      console.error('Gemini error:', errText.slice(0, 300));
      return;
    }

    // Đọc SSE stream từ Gemini và forward về client
    const reader = geminiRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // giữ lại dòng chưa hoàn chỉnh

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;

        try {
          const chunk = JSON.parse(raw);
          const text = chunk?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            res.write(`data: ${JSON.stringify({ text })}\n\n`);
          }
        } catch {
          // bỏ qua chunk lỗi parse
        }
      }
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error('Chat stream error:', err.message);
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: 'Lỗi kết nối đến Gemini.' })}\n\n`);
      res.end();
    }
  }
});

app.listen(PORT, () => {
  console.log(`Japanese Flashcard app is running on http://localhost:${PORT}`);
});
