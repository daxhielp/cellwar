const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory session store
// Session shape:
// {
//   code: string,
//   name: string,
//   questions: Array<{text: string, choices: string[]}>,
//   students: Map<socketId, {name, votedThisRound, lastVoteChoice, crowdReads, studentId, socketId}>,
//   state: 'lobby' | 'question' | 'reveal' | 'stats',
//   currentQuestionIndex: number,
//   currentVotes: number[],
//   timer: NodeJS.Timeout | null,
//   secondsRemaining: number,
//   clutchVotes: {questionIndex, choiceIndex, count} | null,
//   clutchWindow: number[],
//   hostSocketId: string | null,
//   questionStartTime: number,
//   voteHistory: Array<{counts: number[], winnerIndex: number}>,
// }
const sessions = new Map();

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function createSession(name, questions) {
  let code;
  do { code = generateCode(); } while (sessions.has(code));

  const session = {
    code,
    name,
    questions,
    students: new Map(),
    state: 'lobby',
    currentQuestionIndex: -1,
    currentVotes: [],
    timer: null,
    secondsRemaining: 0,
    clutchVotes: null,
    clutchWindow: [],
    hostSocketId: null,
    questionStartTime: 0,
    voteHistory: [],
  };
  sessions.set(code, session);
  return session;
}

// Routes
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/host', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'host.html'));
});

app.get('/join', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'join.html'));
});

app.get('/join/:code', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'student.html'));
});

app.post('/api/session/create', (req, res) => {
  const { name, questions } = req.body;
  if (!name || !Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: 'name and questions[] required' });
  }
  for (const q of questions) {
    if (!q.text || !Array.isArray(q.choices) || q.choices.length < 2 || q.choices.length > 4) {
      return res.status(400).json({ error: 'Each question needs text and 2-4 choices' });
    }
  }
  const session = createSession(name, questions);
  res.json({ sessionCode: session.code });
});

// ── Game helpers ──────────────────────────────────────────────────────────────

const TITLES = [
  { minPct: 1.0, title: 'Crowd Oracle' },
  { minPct: 0.8, title: 'Vibe Reader' },
  { minPct: 0.6, title: 'With the Majority' },
  { minPct: 0.4, title: 'Playing it Safe' },
  { minPct: 0.2, title: 'Certified Contrarian' },
  { minPct: 0.0, title: 'Main Character Energy' },
];

function getTitle(score, total) {
  const pct = total > 0 ? score / total : 0;
  for (const t of TITLES) {
    if (pct >= t.minPct) return t.title;
  }
  return 'Keyboard Warmer';
}

function buildStats(session) {
  const { questions, voteHistory, students, clutchVotes } = session;
  const history = voteHistory || [];

  let mostAgreedIndex = 0, mostAgreedPct = 0;
  for (let i = 0; i < history.length; i++) {
    const total = history[i].counts.reduce((a, b) => a + b, 0);
    if (total === 0) continue;
    const pct = Math.max(...history[i].counts) / total;
    if (pct > mostAgreedPct) { mostAgreedPct = pct; mostAgreedIndex = i; }
  }

  let mostContestedIndex = 0, lowestDominance = Infinity;
  for (let i = 0; i < history.length; i++) {
    const total = history[i].counts.reduce((a, b) => a + b, 0);
    if (total === 0) continue;
    const dominance = Math.max(...history[i].counts) / total;
    if (dominance < lowestDominance) { lowestDominance = dominance; mostContestedIndex = i; }
  }

  const leaderboard = Array.from(students.values())
    .map(s => ({ name: s.name, score: s.crowdReads, title: getTitle(s.crowdReads, questions.length) }))
    .sort((a, b) => b.score - a.score);

  const mA = history[mostAgreedIndex] || { counts: [], winnerIndex: 0 };
  const mAWinner = mA.counts.indexOf(Math.max(...(mA.counts.length ? mA.counts : [0])));
  const mAQ = questions[mostAgreedIndex];

  const mC = history[mostContestedIndex] || { counts: [], winnerIndex: 0 };
  const mCQ = questions[mostContestedIndex];
  const sortedContested = mC.counts
    .map((c, i) => ({ choice: mCQ?.choices[i] || '', count: c }))
    .sort((a, b) => b.count - a.count);

  return {
    mostAgreed: {
      questionText: mAQ?.text || '',
      winnerChoice: mAQ?.choices[mAWinner] || '',
      percentage: Math.round((mostAgreedPct || 0) * 100),
    },
    mostContested: {
      questionText: mCQ?.text || '',
      top2: sortedContested.slice(0, 2),
    },
    clutch: clutchVotes ? {
      questionText: questions[clutchVotes.questionIndex]?.text || '',
      choiceText: questions[clutchVotes.questionIndex]?.choices[clutchVotes.choiceIndex] || '',
      count: clutchVotes.count,
    } : null,
    leaderboard,
    totalQuestions: questions.length,
  };
}

function closeVoting(session, io) {
  if (session.timer) { clearInterval(session.timer); session.timer = null; }
  session.state = 'reveal';

  let winnerIndex = 0;
  for (let i = 1; i < session.currentVotes.length; i++) {
    if (session.currentVotes[i] > session.currentVotes[winnerIndex]) winnerIndex = i;
  }

  // Store vote history
  session.voteHistory[session.currentQuestionIndex] = {
    counts: [...session.currentVotes],
    winnerIndex,
  };

  // Score students — a "crowd read" means you voted with the majority
  for (const student of session.students.values()) {
    if (student.votedThisRound && student.lastVoteChoice === winnerIndex) {
      student.crowdReads++;
    }
    student.votedThisRound = false;
  }

  // Clutch tracking — best clutch-window choice across all questions
  if (session.clutchWindow && session.clutchWindow.length > 0) {
    const maxClutch = Math.max(...session.clutchWindow);
    if (maxClutch > 0) {
      const clutchChoiceIndex = session.clutchWindow.indexOf(maxClutch);
      if (!session.clutchVotes || maxClutch > session.clutchVotes.count) {
        session.clutchVotes = {
          questionIndex: session.currentQuestionIndex,
          choiceIndex: clutchChoiceIndex,
          count: maxClutch,
        };
      }
    }
  }

  io.to(`host:${session.code}`).emit('voting_closed', {
    winnerIndex,
    finalCounts: session.currentVotes,
  });

  for (const socketId of session.students.keys()) {
    io.to(socketId).emit('question_over', { winnerIndex });
  }
}

function startTimer(session, io) {
  session.secondsRemaining = 20;
  session.clutchWindow = new Array(session.currentVotes.length).fill(0);

  session.timer = setInterval(() => {
    session.secondsRemaining--;
    io.to(`session:${session.code}`).emit('timer_tick', { secondsRemaining: session.secondsRemaining });
    if (session.secondsRemaining <= 0) {
      clearInterval(session.timer);
      session.timer = null;
      closeVoting(session, io);
    }
  }, 1000);
}

function startQuestion(session, questionIndex, io) {
  session.state = 'question';
  session.currentQuestionIndex = questionIndex;
  const q = session.questions[questionIndex];
  session.currentVotes = new Array(q.choices.length).fill(0);

  for (const student of session.students.values()) {
    student.votedThisRound = false;
    student.lastVoteChoice = -1;
  }

  io.to(`host:${session.code}`).emit('question_started', {
    question: q.text,
    choices: q.choices,
    questionIndex,
    total: session.questions.length,
  });

  io.to(`session:${session.code}`).emit('question_active', {
    questionText: q.text,
    choices: q.choices,
    questionIndex,
    total: session.questions.length,
    secondsRemaining: 20,
  });

  startTimer(session, io);
}

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  // ── Host registers ────────────────────────────────────────────────────────
  socket.on('register_host', ({ sessionCode }) => {
    const session = sessions.get(sessionCode);
    if (!session) return socket.emit('error_msg', { message: 'Session not found' });
    session.hostSocketId = socket.id;
    socket.data.sessionCode = sessionCode;
    socket.join(`host:${sessionCode}`);
    socket.join(`session:${sessionCode}`);
    socket.emit('host_registered', {
      sessionCode,
      studentCount: session.students.size,
      questionCount: session.questions.length,
      sessionName: session.name,
    });
    console.log(`Host registered for session ${sessionCode}`);
  });

  // ── Student joins ─────────────────────────────────────────────────────────
  socket.on('join_session', ({ sessionCode, name }) => {
    const session = sessions.get(sessionCode);
    if (!session) return socket.emit('error_msg', { message: 'Session not found' });
    if (session.state === 'stats') return socket.emit('error_msg', { message: 'Game already over' });

    // Reconnect: same name already in session
    let existingEntry = null;
    for (const [oldSocketId, student] of session.students.entries()) {
      if (student.name.toLowerCase() === name.trim().toLowerCase()) {
        existingEntry = { oldSocketId, student };
        break;
      }
    }

    if (existingEntry) {
      session.students.delete(existingEntry.oldSocketId);
    }

    const studentId = existingEntry ? existingEntry.student.studentId : uuidv4();
    const student = existingEntry
      ? { ...existingEntry.student, socketId: socket.id }
      : { name: name.trim(), votedThisRound: false, crowdReads: 0, studentId, socketId: socket.id, lastVoteChoice: -1 };

    session.students.set(socket.id, student);
    socket.join(`session:${sessionCode}`);
    socket.data.sessionCode = sessionCode;
    socket.data.studentId = student.studentId;

    socket.emit('joined_ok', { studentId: student.studentId, name: student.name, sessionCode });

    io.to(`host:${sessionCode}`).emit('student_joined', {
      name: student.name,
      totalStudents: session.students.size,
    });

    // If a question is currently active, send it immediately (reconnect case)
    if (session.state === 'question') {
      const q = session.questions[session.currentQuestionIndex];
      socket.emit('question_active', {
        questionText: q.text,
        choices: q.choices,
        questionIndex: session.currentQuestionIndex,
        total: session.questions.length,
        secondsRemaining: session.secondsRemaining,
      });
    }

    console.log(`${student.name} joined session ${sessionCode} (${session.students.size} total)`);
  });

  // ── Host: start first question ────────────────────────────────────────────
  socket.on('start_question', ({ questionIndex }) => {
    const { sessionCode } = socket.data;
    if (!sessionCode) return;
    const session = sessions.get(sessionCode);
    if (!session || socket.id !== session.hostSocketId) return;
    startQuestion(session, questionIndex, io);
  });

  // ── Host: end question early ──────────────────────────────────────────────
  socket.on('end_question_early', () => {
    const { sessionCode } = socket.data;
    if (!sessionCode) return;
    const session = sessions.get(sessionCode);
    if (!session || socket.id !== session.hostSocketId) return;
    if (session.state !== 'question') return;
    closeVoting(session, io);
  });

  // ── Host: next question (starts it immediately) ───────────────────────────
  socket.on('next_question', () => {
    const { sessionCode } = socket.data;
    if (!sessionCode) return;
    const session = sessions.get(sessionCode);
    if (!session || socket.id !== session.hostSocketId) return;

    const nextIndex = session.currentQuestionIndex + 1;
    if (nextIndex >= session.questions.length) {
      session.state = 'stats';
      const stats = buildStats(session);
      io.to(`session:${session.code}`).emit('session_ended', { stats });
      for (const [socketId, student] of session.students.entries()) {
        io.to(socketId).emit('game_over', {
          score: student.crowdReads,
          total: session.questions.length,
          title: getTitle(student.crowdReads, session.questions.length),
        });
      }
    } else {
      startQuestion(session, nextIndex, io);
    }
  });

  // ── Student: submit vote ──────────────────────────────────────────────────
  socket.on('submit_vote', ({ questionId, choiceIndex }) => {
    const { sessionCode } = socket.data;
    if (!sessionCode) return;
    const session = sessions.get(sessionCode);
    if (!session || session.state !== 'question') return;

    const student = session.students.get(socket.id);
    if (!student) return;
    if (typeof choiceIndex !== 'number' || choiceIndex < 0 || choiceIndex >= session.currentVotes.length) return;
    if (student.lastVoteChoice === choiceIndex) return; // same choice, no-op

    // Undo previous vote if changing answer
    if (student.votedThisRound && student.lastVoteChoice >= 0) {
      session.currentVotes[student.lastVoteChoice]--;
      if (session.secondsRemaining <= 10) {
        session.clutchWindow[student.lastVoteChoice] = Math.max(0, (session.clutchWindow[student.lastVoteChoice] || 0) - 1);
      }
    }

    student.votedThisRound = true;
    student.lastVoteChoice = choiceIndex;
    session.currentVotes[choiceIndex]++;

    // Track clutch window (last 10 seconds)
    if (session.secondsRemaining <= 10) {
      session.clutchWindow[choiceIndex] = (session.clutchWindow[choiceIndex] || 0) + 1;
    }

    socket.emit('vote_accepted', { choiceIndex });

    io.to(`host:${session.code}`).emit('vote_update', {
      questionId: session.currentQuestionIndex,
      choiceIndex,
      voteCounts: session.currentVotes,
    });
  });

  // ── Disconnect cleanup ────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const { sessionCode } = socket.data;
    if (sessionCode) {
      const session = sessions.get(sessionCode);
      if (session) {
        session.students.delete(socket.id);
        io.to(`host:${sessionCode}`).emit('student_joined', {
          name: null,
          totalStudents: session.students.size,
        });
      }
    }
    console.log('Client disconnected:', socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`CELL WAR running on http://localhost:${PORT}`);
});
