/**
 * Music Service - Lavalink + Shoukaku v4 기반
 *
 * 동시 재생 요청 레이스 방지, exception/stuck/loadFailed 복구,
 * 강퇴(4014)·노드 재연결 시 대기열 고착 방지를 포함한다.
 */

// 길드별 대기열 관리
const queues = new Map();

// 길드별 음성 채널 접속 직렬화용 Promise (동시 /음악 재생 레이스 방지)
const connectingPromises = new Map();

// Shoukaku 인스턴스 참조 (init에서 설정)
let shoukaku = null;

/**
 * Shoukaku 인스턴스 설정 (index.js에서 호출)
 */
function init(shoukakuInstance) {
  shoukaku = shoukakuInstance;
}

/**
 * Shoukaku Connection이 실제로 살아있는지 판정 (State.CONNECTED === 1 && channelId 존재)
 */
function isConnectionAlive(conn) {
  if (!conn) return false;
  if (typeof conn.state === 'number' && conn.state !== 1) return false;
  if ('channelId' in conn && !conn.channelId) return false;
  return true;
}

/**
 * Lavalink 노드 가져오기
 */
function getNode() {
  if (!shoukaku) throw new Error('사용 가능한 Lavalink 노드가 없습니다. (shoukaku 미초기화)');
  for (const [name, node] of shoukaku.nodes) {
    console.log(`[getNode] 노드: ${name}, state: ${node.state}`);
    if (node.state === 1) return node;
  }
  throw new Error('사용 가능한 Lavalink 노드가 없습니다.');
}

/**
 * 대기열 가져오기 (없으면 생성)
 */
function getQueue(guildId) {
  if (!queues.has(guildId)) {
    queues.set(guildId, {
      songs: [],
      player: null,
      voiceChannelId: null,
      textChannel: null,
      playing: false,
      paused: false,
      playGeneration: 0,
      lastExceptionGen: -1,
      endChain: Promise.resolve(),
      disconnectTimer: null,
    });
  }
  return queues.get(guildId);
}

/**
 * 곡 추가
 */
function addSong(guildId, song) {
  const queue = getQueue(guildId);
  queue.songs.push(song);
  return queue.songs.length;
}

/**
 * YouTube 검색 또는 URL에서 곡 정보 추출
 */
async function searchAndGetInfo(query) {
  const node = getNode();

  const urlPattern = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\//;
  let searchQuery;

  if (urlPattern.test(query)) {
    try {
      const urlObj = new URL(query.startsWith('http') ? query : `https://${query}`);
      urlObj.searchParams.delete('list');
      urlObj.searchParams.delete('start_radio');
      urlObj.searchParams.delete('index');
      searchQuery = urlObj.toString();
    } catch {
      searchQuery = query;
    }
  } else {
    searchQuery = `ytsearch:${query}`;
  }

  const result = await node.rest.resolve(searchQuery);

  if (!result || result.loadType === 'empty' || result.loadType === 'error') {
    return null;
  }

  let track;

  switch (result.loadType) {
    case 'track':
      track = result.data;
      break;
    case 'search':
      if (!result.data.length) return null;
      track = pickBestTrack(result.data, query);
      break;
    case 'playlist':
      if (!result.data.tracks.length) return null;
      track = result.data.tracks[0];
      break;
    default:
      return null;
  }

  return {
    title: track.info.title,
    url: track.info.uri,
    duration: formatDuration(Math.floor(track.info.length / 1000)),
    durationSec: Math.floor(track.info.length / 1000),
    thumbnail: track.info.artworkUrl || null,
    channel: track.info.author || '알 수 없음',
    encoded: track.encoded,
  };
}

/**
 * 검색 결과에서 최적 트랙 선택
 */
function pickBestTrack(tracks, query) {
  if (!query || tracks.length <= 1) return tracks[0];

  const q = query.toLowerCase().replace(/[^\w\s가-힣]/g, '');
  const qWords = q.split(/\s+/).filter((w) => w.length > 1);

  if (qWords.length === 0) return tracks[0];

  const valid = tracks.filter((t) => !t.info.isStream && t.info.length > 0 && t.info.length <= 3600000);
  const candidates = valid.length > 0 ? valid : tracks;

  let bestIdx = 0;
  let bestScore = 0;

  candidates.forEach((t, i) => {
    const title = (t.info.title || '').toLowerCase().replace(/[^\w\s가-힣]/g, '');
    const matchedWords = qWords.filter((w) => title.includes(w));
    const score = matchedWords.length / qWords.length;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  });

  if (bestScore > 0.5 && bestIdx !== 0) {
    const firstTitle = (candidates[0].info.title || '').toLowerCase().replace(/[^\w\s가-힣]/g, '');
    const firstWords = qWords.filter((w) => firstTitle.includes(w));
    const firstScore = firstWords.length / qWords.length;
    if (bestScore > firstScore) {
      return candidates[bestIdx];
    }
  }

  return candidates[0];
}

/**
 * 현재 곡 재생
 * @returns {Promise<{ started: boolean, song: object | null }>}
 */
async function playCurrentSong(guildId) {
  const queue = getQueue(guildId);

  if (queue.songs.length === 0) {
    queue.playing = false;
    queue.paused = false;
    startDisconnectTimer(guildId);
    return { started: false, song: null };
  }

  clearDisconnectTimer(guildId);

  const song = queue.songs[0];
  queue.playing = true;
  queue.paused = false;
  queue.playGeneration += 1;
  const gen = queue.playGeneration;

  try {
    if (!queue.player) {
      throw new Error('Lavalink 플레이어가 없습니다.');
    }

    let encoded = song.encoded;
    if (!encoded) {
      const node = getNode();
      const result = await node.rest.resolve(song.url);
      if (!result || result.loadType === 'empty' || result.loadType === 'error') {
        throw new Error('트랙을 로드할 수 없습니다.');
      }
      const track = result.loadType === 'track' ? result.data : result.data.tracks?.[0] || result.data[0];
      if (!track) throw new Error('트랙을 찾을 수 없습니다.');
      encoded = track.encoded;
    }

    // 이전 일시정지 상태가 남아 무음으로 멈추는 것을 막기 위해 paused: false 명시
    await queue.player.playTrack({ track: { encoded }, paused: false });
    if (queues.get(guildId) !== queue || queue.playGeneration !== gen) {
      return { started: false, song: null };
    }
    return { started: true, song };
  } catch (err) {
    console.error('음악 재생 오류:', err);

    // 정지(stop)되었거나 다른 세대가 이미 덮어썼다면 건드리지 않음
    if (queues.get(guildId) !== queue || queue.playGeneration !== gen) {
      return { started: false, song: null };
    }

    queue.songs.shift();
    if (queue.textChannel) {
      queue.textChannel.send(`❌ **${song.title}** 재생에 실패했습니다. 다음 곡으로 넘어갑니다.`).catch(() => {});
    }
    if (queue.songs.length > 0) {
      return playCurrentSong(guildId);
    }
    queue.playing = false;
    queue.paused = false;
    startDisconnectTimer(guildId);
    return { started: false, song: null };
  }
}

/**
 * 음성 채널 연결 + Shoukaku 플레이어 세팅
 * 동시 호출이 들어오면 진행 중인 접속 Promise를 공유해 첫 번째 연결을 끊어버리는 레이스를 방지한다.
 */
async function connectAndSetup(guildId, voiceChannel, textChannel, adapterCreator) {
  let waited = false;
  while (connectingPromises.has(guildId)) {
    waited = true;
    await connectingPromises.get(guildId).catch(() => {});
  }

  const queue = getQueue(guildId);
  const existingConn = shoukaku?.connections?.get(guildId);
  const alive = isConnectionAlive(existingConn);

  const shouldMoveIdleChannel =
    queue.player &&
    alive &&
    !waited &&
    queue.voiceChannelId &&
    queue.voiceChannelId !== voiceChannel.id &&
    !queue.playing &&
    queue.songs.length === 0;

  // 기존 플레이어가 살아 있고 채널 이동이 필요 없는 경우 바로 재사용
  if (queue.player && alive && !shouldMoveIdleChannel) {
    queue.textChannel = textChannel;
    return;
  }

  const connectPromise = (async () => {
    if (shouldMoveIdleChannel) {
      stop(guildId);
    } else if (queue.player && !alive) {
      // 죽은 플레이어 참조 + 잔여 대기열 정리 (고착 방지)
      queue.player = null;
      queue.songs = [];
      queue.playing = false;
      queue.paused = false;
      queue.voiceChannelId = null;
    }

    const targetQueue = getQueue(guildId);

    // 기존 stale 연결(또는 유휴 채널 이동 직후 연결)이 있으면 락 안에서 정리 후 대기
    try {
      const stale = shoukaku.connections.get(guildId);
      if (stale || shouldMoveIdleChannel) {
        console.log(`[connectAndSetup] 기존 연결 정리 후 재접속: ${guildId}`);
        await Promise.resolve(shoukaku.leaveVoiceChannel(guildId)).catch(() => {});
        await new Promise((r) => setTimeout(r, 800));
      }
    } catch (e) {
      console.warn('[connectAndSetup] stale 연결 정리 실패:', e.message);
    }

    const player = await shoukaku.joinVoiceChannel({
      guildId: guildId,
      channelId: voiceChannel.id,
      shardId: 0,
      deaf: true,
    });

    // 접속 도중 /음악 정지 등으로 큐가 폐기된 경우 방금 만든 연결을 즉시 정리
    if (queues.get(guildId) !== targetQueue) {
      await Promise.resolve(shoukaku.leaveVoiceChannel(guildId)).catch(() => {});
      throw new Error('접속 중 재생이 정지되었습니다.');
    }

    // 플레이어 이벤트 직렬 처리 (end 이벤트 유실 방지)
    player.on('end', (data) => {
      if (data.reason === 'replaced' || data.reason === 'cleanup') return;

      const q = queues.get(guildId);
      if (!q || q.player !== player || !q.playing) return;

      const finishedGen = q.playGeneration;
      q.endChain = q.endChain
        .then(async () => {
          const cur = queues.get(guildId);
          if (!cur || cur.player !== player) return;
          // 이미 다음 트랙 재생이 시작된 세대라면 중복 shift 방지
          if (cur.playGeneration !== finishedGen) return;

          const endedSong = cur.songs.shift();
          if (data.reason === 'loadFailed' && cur.lastExceptionGen !== finishedGen && cur.textChannel && endedSong) {
            cur.textChannel
              .send(`⚠️ **${endedSong.title}** 오디오 스트림 로드에 실패했습니다. 다음 곡으로 넘어갑니다.`)
              .catch(() => {});
          }

          if (cur.songs.length > 0) {
            const { started, song: playedSong } = await playCurrentSong(guildId);
            if (started && playedSong && cur.textChannel) {
              cur.textChannel.send(`🎵 **지금 재생:** ${playedSong.title} [${playedSong.duration}]`).catch(() => {});
            }
          } else {
            cur.playing = false;
            cur.paused = false;
            if (cur.textChannel) {
              cur.textChannel.send('📭 대기열의 모든 곡을 재생했습니다. 3분 후 자동으로 퇴장합니다.').catch(() => {});
            }
            startDisconnectTimer(guildId);
          }
        })
        .catch((err) => {
          console.error('[musicService] end 이벤트 처리 오류:', err);
        });
    });

    player.on('exception', (error) => {
      const reason = error?.exception?.message || error?.message || '알 수 없는 스트림 오류';
      console.error('Lavalink 플레이어 예외:', reason, error);

      const q = queues.get(guildId);
      if (!q || q.player !== player) return;
      q.lastExceptionGen = q.playGeneration;

      const currentSong = q.songs[0];
      if (q.textChannel && currentSong) {
        q.textChannel
          .send(`⚠️ **${currentSong.title}** 재생 중 오류가 발생했습니다: \`${String(reason).slice(0, 120)}\``)
          .catch(() => {});
      }
    });

    player.on('stuck', (data) => {
      console.warn('Lavalink 트랙 멈춤(stuck) 감지:', data);
      const q = queues.get(guildId);
      if (!q || q.player !== player) return;

      const currentSong = q.songs[0];
      if (q.textChannel && currentSong) {
        q.textChannel
          .send(`⚠️ **${currentSong.title}** 오디오 스트림이 멈춰 다음 곡으로 넘어갑니다.`)
          .catch(() => {});
      }
      Promise.resolve(player.stopTrack()).catch(() => {});
    });

    player.on('closed', (data) => {
      console.warn('Lavalink 플레이어 연결 끊김:', data);
      const q = queues.get(guildId);
      if (!q || q.player !== player) return;

      // 4014는 채널 이동 시에도 잠시 발생할 수 있으므로 1.5초 후 실제 연결 생존 여부 확인
      if (data.code === 4014) {
        const timer = setTimeout(() => {
          const cur = queues.get(guildId);
          if (!cur || cur.player !== player) return;
          const activeConn = shoukaku?.connections?.get(guildId);
          if (!isConnectionAlive(activeConn)) {
            console.warn(`[closed:4014] 연결이 복구되지 않아 대기열과 연결을 정리합니다: ${guildId}`);
            stop(guildId);
          }
        }, 1500);
        if (typeof timer.unref === 'function') timer.unref();
        return;
      }

      stop(guildId);
    });

    targetQueue.player = player;
    targetQueue.voiceChannelId = voiceChannel.id;
    targetQueue.textChannel = textChannel;
  })();

  connectingPromises.set(guildId, connectPromise);
  try {
    await connectPromise;
  } finally {
    if (connectingPromises.get(guildId) === connectPromise) {
      connectingPromises.delete(guildId);
    }
  }
}

/**
 * Lavalink 노드 연결 끊김 또는 비-resume 재연결 시 해당 노드의 길드 큐 정리
 */
function handleNodeDisconnect(nodeName = null) {
  for (const [guildId, q] of [...queues.entries()]) {
    const playerNodeName = q.player?.node?.name;
    if (nodeName && playerNodeName !== nodeName) continue;

    if (q.textChannel && q.playing) {
      q.textChannel
        .send('⚠️ 음악 서버(Lavalink) 연결이 초기화되어 대기열을 정리했습니다. 다시 재생해주세요.')
        .catch(() => {});
    }
    stop(guildId);
  }
}

/**
 * 스킵
 */
async function skip(guildId) {
  const queue = getQueue(guildId);
  if (!queue.player || !queue.playing) return false;
  queue.paused = false;
  await queue.player.stopTrack();
  return true;
}

/**
 * 정지
 */
function stop(guildId) {
  const queue = queues.get(guildId);
  if (!queue) return true;

  const player = queue.player;
  queue.player = null; // closed 이벤트에서 이 큐를 건드리지 않게 먼저 해제
  queue.voiceChannelId = null;
  queue.songs = [];
  queue.playing = false;
  queue.paused = false;
  clearDisconnectTimer(guildId);
  queues.delete(guildId);

  if (player || shoukaku?.connections?.has(guildId)) {
    try {
      if (shoukaku) Promise.resolve(shoukaku.leaveVoiceChannel(guildId)).catch(() => {});
    } catch (err) {
      console.error('음성채널 퇴장 오류:', err);
    }
  }

  return true;
}

/**
 * 일시정지
 */
async function pause(guildId) {
  const queue = getQueue(guildId);
  if (!queue.player || !queue.playing) return { ok: false, reason: 'not_playing' };
  if (queue.paused) return { ok: false, reason: 'already_paused' };
  await queue.player.setPaused(true);
  queue.paused = true;
  return { ok: true };
}

/**
 * 다시재생
 */
async function resume(guildId) {
  const queue = getQueue(guildId);
  if (!queue.player || !queue.playing) return { ok: false, reason: 'not_playing' };
  if (!queue.paused) return { ok: false, reason: 'not_paused' };
  await queue.player.setPaused(false);
  queue.paused = false;
  return { ok: true };
}

/**
 * 대기열에서 특정 곡 제거 (index: 대기열 번호, 1부터 시작 = songs[1]부터)
 * songs[0]은 현재 재생 중이므로 제거 대상 아님
 */
function removeSong(guildId, index) {
  const queue = getQueue(guildId);
  if (index < 1 || index >= queue.songs.length) return null;
  const [removed] = queue.songs.splice(index, 1);
  return removed;
}

/**
 * 대기열 정보
 */
function getQueueInfo(guildId) {
  const queue = getQueue(guildId);
  return {
    songs: [...queue.songs],
    playing: queue.playing,
    paused: queue.paused,
  };
}

/**
 * 3분 후 자동 퇴장 타이머
 */
function startDisconnectTimer(guildId) {
  const queue = getQueue(guildId);
  clearDisconnectTimer(guildId);

  queue.disconnectTimer = setTimeout(() => {
    const q = queues.get(guildId);
    if (q && !q.playing && q.songs.length === 0) {
      if (q.textChannel) {
        q.textChannel.send('👋 3분간 재생이 없어 음성채널에서 퇴장합니다.').catch(() => {});
      }
      stop(guildId);
    }
  }, 3 * 60 * 1000);
}

/**
 * 타이머 취소
 */
function clearDisconnectTimer(guildId) {
  const queue = queues.get(guildId);
  if (queue?.disconnectTimer) {
    clearTimeout(queue.disconnectTimer);
    queue.disconnectTimer = null;
  }
}

/**
 * 초를 MM:SS 또는 HH:MM:SS 형식으로 변환
 */
function formatDuration(seconds) {
  if (!seconds || seconds === 0) return 'LIVE';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function resetRuntimeStateForTests() {
  for (const guildId of queues.keys()) clearDisconnectTimer(guildId);
  queues.clear();
  connectingPromises.clear();
}

module.exports = {
  init,
  isConnectionAlive,
  getQueue,
  addSong,
  removeSong,
  searchAndGetInfo,
  playCurrentSong,
  connectAndSetup,
  handleNodeDisconnect,
  skip,
  stop,
  pause,
  resume,
  getQueueInfo,
  resetRuntimeStateForTests,
};
