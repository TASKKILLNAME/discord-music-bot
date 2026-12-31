const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const musicService = require('../src/services/musicService');

function makeFakeShoukaku({ joinDelayMs = 30 } = {}) {
  const connections = new Map();
  let joinCount = 0;
  let leaveCount = 0;

  const shoukaku = {
    connections,
    nodes: new Map(),
    get joinCount() { return joinCount; },
    get leaveCount() { return leaveCount; },
    async joinVoiceChannel({ guildId, channelId }) {
      joinCount += 1;
      await new Promise((r) => setTimeout(r, joinDelayMs));
      const player = new EventEmitter();
      player.node = { name: 'home' };
      player.played = [];
      player.pausedCalls = [];
      player.stopCount = 0;
      player.playTrack = async (opts) => {
        player.played.push(opts);
      };
      player.setPaused = async (flag) => {
        player.pausedCalls.push(flag);
      };
      player.stopTrack = async () => {
        player.stopCount += 1;
      };
      // 실제 Shoukaku v4 Connection 형태 (state: State.CONNECTED = 1, channelId)
      connections.set(guildId, { guildId, channelId, state: 1 });
      return player;
    },
    async leaveVoiceChannel(guildId) {
      leaveCount += 1;
      connections.delete(guildId);
    },
  };
  return shoukaku;
}

test('동시 connectAndSetup 호출(다른 채널 포함)은 직렬화되어 첫 연결을 끊어버리지 않는다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku();
  musicService.init(shoukaku);

  const textChannel = { send: async () => {} };
  await Promise.all([
    musicService.connectAndSetup('g1', { id: 'vc1' }, textChannel),
    musicService.connectAndSetup('g1', { id: 'vc2' }, textChannel),
  ]);

  assert.equal(shoukaku.joinCount, 1, '동시 요청 시 joinVoiceChannel은 1회만 호출');
  assert.equal(shoukaku.leaveCount, 0, '다른 채널 동시 요청이 첫 연결을 끊지 않아야 함');
  assert.equal(musicService.getQueue('g1').voiceChannelId, 'vc1');
});

test('접속 도중 stop()이 호출되면 방금 만든 연결을 정리하고 예외를 던진다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku({ joinDelayMs: 40 });
  musicService.init(shoukaku);

  const textChannel = { send: async () => {} };
  const p = musicService.connectAndSetup('g-stop', { id: 'vc1' }, textChannel);
  await new Promise((r) => setTimeout(r, 10));
  musicService.stop('g-stop');

  await assert.rejects(p, /정지/);
  assert.equal(shoukaku.connections.has('g-stop'), false);
});

test('연결이 죽은(state=3) 상태에서 재접속하면 기존 잔여 대기열도 정리해 고착을 막는다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku({ joinDelayMs: 10 });
  musicService.init(shoukaku);

  const textChannel = { send: async () => {} };
  await musicService.connectAndSetup('g-stale', { id: 'vc1' }, textChannel);
  musicService.addSong('g-stale', { title: '찌꺼기곡', url: 'https://yt/old', duration: '3:00', encoded: 'old' });

  // 연결이 DISCONNECTED(3) 상태로 남고 큐에 곡이 남아 있는 상황 모사
  shoukaku.connections.set('g-stale', { guildId: 'g-stale', channelId: null, state: 3 });

  await musicService.connectAndSetup('g-stale', { id: 'vc1' }, textChannel);
  const pos = musicService.addSong('g-stale', { title: '새곡', url: 'https://yt/new', duration: '3:00', encoded: 'new' });
  assert.equal(pos, 1, '잔여 대기열이 정리되어 새 곡이 1번(즉시 재생)으로 들어가야 함');
});

test('playCurrentSong은 paused: false와 실제 재생된 곡을 반환하고, pause/resume 상태를 정확히 검증한다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku({ joinDelayMs: 10 });
  musicService.init(shoukaku);

  const textChannel = { send: async () => {} };
  await musicService.connectAndSetup('g2', { id: 'vc1' }, textChannel);
  musicService.addSong('g2', { title: '눈이 오잖아', url: 'https://yt/1', duration: '3:50', encoded: 'enc-1' });

  const res = await musicService.playCurrentSong('g2');
  assert.equal(res.started, true);
  assert.equal(res.song.title, '눈이 오잖아');
  const q = musicService.getQueue('g2');
  assert.deepEqual(q.player.played[0], { track: { encoded: 'enc-1' }, paused: false });

  assert.deepEqual(await musicService.resume('g2'), { ok: false, reason: 'not_paused' });
  assert.deepEqual(await musicService.pause('g2'), { ok: true });
  assert.deepEqual(await musicService.pause('g2'), { ok: false, reason: 'already_paused' });
  assert.deepEqual(await musicService.resume('g2'), { ok: true });
});

test('exception 및 loadFailed/stuck 발생 시 텍스트 채널에 오류를 안내하고 다음 곡으로 복구한다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku({ joinDelayMs: 10 });
  musicService.init(shoukaku);

  const sent = [];
  const textChannel = { send: async (msg) => { sent.push(msg); } };
  await musicService.connectAndSetup('g3', { id: 'vc1' }, textChannel);
  musicService.addSong('g3', { title: '곡1', url: 'https://yt/1', duration: '3:00', encoded: 'enc-1' });
  musicService.addSong('g3', { title: '곡2', url: 'https://yt/2', duration: '3:10', encoded: 'enc-2' });

  await musicService.playCurrentSong('g3');
  const q = musicService.getQueue('g3');

  q.player.emit('exception', { exception: { message: 'Stream failed 403' } });
  q.player.emit('end', { reason: 'loadFailed' });
  await q.endChain;

  assert.ok(sent.some((m) => m.includes('Stream failed 403')), '예외 원인이 채널에 안내됨');
  assert.equal(sent.filter((m) => m.includes('로드에 실패')).length, 0, 'exception과 중복 안내하지 않음');
  assert.equal(q.songs[0].title, '곡2', '다음 곡으로 정상 이동');
  assert.equal(q.player.played.length, 2);

  q.player.emit('stuck', { thresholdMs: 10000 });
  assert.equal(q.player.stopCount, 1);
  assert.ok(sent.some((m) => m.includes('스트림이 멈춰')));
});

test('closed(4014 강퇴: state=3) 및 노드 disconnect(nodeName) 시 대기열이 고착되지 않고 정리된다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku({ joinDelayMs: 10 });
  musicService.init(shoukaku);

  const sent = [];
  const textChannel = { send: async (msg) => { sent.push(msg); } };
  await musicService.connectAndSetup('g4', { id: 'vc1' }, textChannel);
  musicService.addSong('g4', { title: '곡A', url: 'https://yt/a', duration: '3:00', encoded: 'enc-a' });
  await musicService.playCurrentSong('g4');

  // 실제 Shoukaku 강퇴: connections Map에 객체는 남아있되 state=3(DISCONNECTED), channelId=null
  shoukaku.connections.set('g4', { guildId: 'g4', channelId: null, state: 3 });
  const q = musicService.getQueue('g4');
  q.player.emit('closed', { code: 4014, reason: 'Disconnected' });

  await new Promise((r) => setTimeout(r, 1600));
  assert.equal(musicService.getQueueInfo('g4').songs.length, 0, '4014 강퇴 후 대기열 정리');
  assert.equal(shoukaku.connections.has('g4'), false, 'Shoukaku 연결도 정리');

  // 노드 disconnect('home') 복구
  await musicService.connectAndSetup('g5', { id: 'vc1' }, textChannel);
  musicService.addSong('g5', { title: '곡B', url: 'https://yt/b', duration: '3:00', encoded: 'enc-b' });
  await musicService.playCurrentSong('g5');
  musicService.handleNodeDisconnect('home');
  assert.equal(musicService.getQueueInfo('g5').songs.length, 0);
  assert.ok(sent.some((m) => m.includes('Lavalink')));
});

test('회귀 1~4: 다른 노드 이벤트 보호, playTrack 중 stop() 무시, 유휴 중 TTS end 무시, 3중 동시 접속 직렬화', async () => {
  musicService.resetRuntimeStateForTests();
  let attempt = 0;
  const connections = new Map();
  let joinCount = 0;
  let leaveCount = 0;

  const shoukaku = {
    connections,
    nodes: new Map(),
    async joinVoiceChannel({ guildId, channelId }) {
      joinCount += 1;
      attempt += 1;
      await new Promise((r) => setTimeout(r, 25));
      if (attempt === 1) throw new Error('first join failed');
      const player = new EventEmitter();
      player.node = { name: 'home' };
      player.playTrack = async () => {
        await new Promise((r) => setTimeout(r, 30));
        throw new Error('track failed after stop');
      };
      player.stopTrack = async () => {};
      connections.set(guildId, { guildId, channelId, state: 1 });
      return player;
    },
    async leaveVoiceChannel(guildId) {
      leaveCount += 1;
      connections.delete(guildId);
    },
  };
  musicService.init(shoukaku);

  // 4) 첫 접속 실패 후 대기자 B, C가 함께 깨어나도 while 루프로 직렬화됨
  const sent = [];
  const textChannel = { send: async (m) => { sent.push(m); } };
  const results = await Promise.allSettled([
    musicService.connectAndSetup('g-multi', { id: 'vc1' }, textChannel),
    musicService.connectAndSetup('g-multi', { id: 'vc1' }, textChannel),
    musicService.connectAndSetup('g-multi', { id: 'vc1' }, textChannel),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(results[2].status, 'fulfilled');
  assert.equal(joinCount, 2, '실패 1회 + 성공 1회만 호출');
  assert.equal(leaveCount, 0, 'B의 접속을 C가 끊지 않아야 함');

  // 1) 다른 노드 disconnect가 접속 완료/대기 중인 길드를 건드리지 않음
  musicService.handleNodeDisconnect('other-node');
  assert.ok(musicService.getQueue('g-multi').player, '다른 노드 이벤트로 정리되지 않음');

  // 3) 유휴 상태(playing=false)에서 TTS가 낸 end 이벤트는 음악 종료 메시지를 보내지 않음
  const q = musicService.getQueue('g-multi');
  q.playing = false;
  q.player.emit('end', { reason: 'finished' });
  await q.endChain;
  assert.equal(sent.length, 0, '유휴 중 end 이벤트는 무시');

  // 2) playTrack 도중 stop() 후 실패해도 오류 메시지/타이머를 남기지 않음
  musicService.addSong('g-multi', { title: '중단곡', url: 'https://yt/x', duration: '3:00', encoded: 'enc-x' });
  const playPromise = musicService.playCurrentSong('g-multi');
  await new Promise((r) => setTimeout(r, 10));
  musicService.stop('g-multi');
  const playRes = await playPromise;
  assert.equal(playRes.started, false);
  assert.equal(sent.length, 0, 'stop 이후 실패 알림을 보내지 않아야 함');
});

test('유휴 상태 채널 이동 중 동시 요청이 들어와도 락 안에서 직렬화되어 새 연결을 끊지 않는다', async () => {
  musicService.resetRuntimeStateForTests();
  const shoukaku = makeFakeShoukaku({ joinDelayMs: 20 });
  musicService.init(shoukaku);

  const textChannel = { send: async () => {} };
  await musicService.connectAndSetup('g-move', { id: 'vc1' }, textChannel);
  assert.equal(musicService.getQueue('g-move').voiceChannelId, 'vc1');

  // 유휴 상태에서 vc2 이동과 동시에 들어온 두 번째 요청
  await Promise.all([
    musicService.connectAndSetup('g-move', { id: 'vc2' }, textChannel),
    musicService.connectAndSetup('g-move', { id: 'vc2' }, textChannel),
  ]);

  assert.equal(musicService.getQueue('g-move').voiceChannelId, 'vc2');
  assert.equal(shoukaku.joinCount, 2, '초기 vc1 1회 + 이동 vc2 1회만 호출');
});
