const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const {
  addSong,
  removeSong,
  searchAndGetInfo,
  playCurrentSong,
  connectAndSetup,
  skip,
  stop,
  pause,
  resume,
  getQueueInfo,
} = require('../services/musicService');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('음악')
    .setDescription('YouTube 음악을 재생합니다')
    .addSubcommand((sub) =>
      sub
        .setName('재생')
        .setDescription('YouTube에서 음악을 검색하여 재생합니다')
        .addStringOption((opt) =>
          opt
            .setName('검색어')
            .setDescription('YouTube 검색어 또는 URL')
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('정지').setDescription('재생을 중지하고 봇이 퇴장합니다')
    )
    .addSubcommand((sub) =>
      sub.setName('스킵').setDescription('현재 곡을 건너뜁니다')
    )
    .addSubcommand((sub) =>
      sub.setName('대기열').setDescription('현재 재생 대기열을 확인합니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('제거')
        .setDescription('대기열에서 특정 곡을 제거합니다')
        .addIntegerOption((opt) =>
          opt
            .setName('번호')
            .setDescription('제거할 곡의 대기열 번호 (대기열에서 확인)')
            .setRequired(true)
            .setMinValue(1)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('일시정지').setDescription('음악을 일시정지합니다')
    )
    .addSubcommand((sub) =>
      sub.setName('다시재생').setDescription('일시정지된 음악을 다시 재생합니다')
    ),

  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();

    switch (subcommand) {
      case '재생':
        return this.handlePlay(interaction);
      case '정지':
        return this.handleStop(interaction);
      case '스킵':
        return this.handleSkip(interaction);
      case '대기열':
        return this.handleQueue(interaction);
      case '제거':
        return this.handleRemove(interaction);
      case '일시정지':
        return this.handlePause(interaction);
      case '다시재생':
        return this.handleResume(interaction);
    }
  },

  async handlePlay(interaction) {
    const query = interaction.options.getString('검색어');

    // 음성채널 확인
    const voiceChannel = interaction.member.voice.channel;
    if (!voiceChannel) {
      return interaction.reply({
        content: '❌ 먼저 음성채널에 접속해주세요!',
        flags: MessageFlags.Ephemeral,
      });
    }

    // 봇 권한 확인
    const permissions = voiceChannel.permissionsFor(interaction.guild.members.me);
    if (!permissions.has('Connect') || !permissions.has('Speak')) {
      return interaction.reply({
        content: '❌ 봇에 음성채널 접속/말하기 권한이 없습니다.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();

    try {
      // YouTube 검색
      const songInfo = await searchAndGetInfo(query);
      if (!songInfo) {
        return interaction.editReply({
          content: '❌ 검색 결과를 찾을 수 없습니다.',
        });
      }

      const guildId = interaction.guild.id;

      // 음성채널 연결
      await connectAndSetup(
        guildId,
        voiceChannel,
        interaction.channel,
        interaction.guild.voiceAdapterCreator
      );

      // 대기열에 추가
      const position = addSong(guildId, songInfo);

      if (position === 1) {
        // 대기열의 첫 번째 곡일 때만 재생 시작
        const { started, song: playedSong } = await playCurrentSong(guildId);
        if (!started || !playedSong) {
          return interaction.editReply({
            content: `❌ **${songInfo.title}** 재생을 시작하지 못했습니다. 잠시 후 다시 시도해주세요.`,
          });
        }

        const embed = new EmbedBuilder()
          .setTitle('🎵 지금 재생')
          .setDescription(`**[${playedSong.title}](${playedSong.url})**`)
          .addFields(
            { name: '⏱️ 길이', value: playedSong.duration, inline: true },
            { name: '📺 채널', value: playedSong.channel, inline: true },
            { name: '🔊 음성채널', value: voiceChannel.name, inline: true }
          )
          .setColor(0xFF0000);

        if (playedSong.thumbnail) {
          embed.setThumbnail(playedSong.thumbnail);
        }

        await interaction.editReply({ embeds: [embed] });
      } else {
        // 대기열에 추가됨
        const embed = new EmbedBuilder()
          .setTitle('✅ 대기열에 추가')
          .setDescription(`**[${songInfo.title}](${songInfo.url})**`)
          .addFields(
            { name: '⏱️ 길이', value: songInfo.duration, inline: true },
            { name: '📺 채널', value: songInfo.channel, inline: true },
            { name: '🔢 대기열 순서', value: `${position}번째`, inline: true }
          )
          .setColor(0x00FF00);

        if (songInfo.thumbnail) {
          embed.setThumbnail(songInfo.thumbnail);
        }

        await interaction.editReply({ embeds: [embed] });
      }
    } catch (err) {
      console.error('음악 재생 오류:', err);
      await interaction.editReply({
        content: `❌ 음악 재생 실패: ${err.message}`,
      });
    }
  },

  async handleStop(interaction) {
    const guildId = interaction.guild.id;
    stop(guildId);

    await interaction.reply({
      content: '⏹️ 재생을 중지하고 퇴장합니다.',
    });
  },

  async handleSkip(interaction) {
    const guildId = interaction.guild.id;
    const queueInfo = getQueueInfo(guildId);

    if (!queueInfo.playing) {
      return interaction.reply({
        content: '❌ 현재 재생 중인 곡이 없습니다.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const skippedSong = queueInfo.songs[0];
    await interaction.deferReply();
    const ok = await skip(guildId);
    if (!ok) {
      return interaction.editReply({
        content: '❌ 건너뛸 수 있는 재생 중인 곡이 없습니다.',
      });
    }

    await interaction.editReply({
      content: `⏭️ **${skippedSong?.title || '현재 곡'}**을(를) 건너뛰었습니다.`,
    });
  },

  async handleQueue(interaction) {
    const guildId = interaction.guild.id;
    const queueInfo = getQueueInfo(guildId);

    if (queueInfo.songs.length === 0) {
      return interaction.reply({
        content: '📭 대기열이 비어있습니다.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const nowPlaying = queueInfo.songs[0];
    const upcoming = queueInfo.songs.slice(1, 11); // 최대 10곡 표시

    let description = `**지금 재생 중:**\n🎵 [${nowPlaying.title}](${nowPlaying.url}) [${nowPlaying.duration}]\n`;

    if (upcoming.length > 0) {
      description += '\n**다음 곡:**\n';
      upcoming.forEach((song, i) => {
        description += `**${i + 1}.** [${song.title}](${song.url}) [${song.duration}]\n`;
      });
    }

    if (queueInfo.songs.length > 11) {
      description += `\n... 그 외 ${queueInfo.songs.length - 11}곡`;
    }

    const totalDuration = queueInfo.songs.reduce((acc, s) => acc + (s.durationSec || 0), 0);

    const embed = new EmbedBuilder()
      .setTitle('📋 재생 대기열')
      .setDescription(description)
      .setFooter({ text: `총 ${queueInfo.songs.length}곡 | 총 길이: ${formatTotalDuration(totalDuration)}` })
      .setColor(0x5865F2);

    await interaction.reply({ embeds: [embed] });
  },

  async handleRemove(interaction) {
    const guildId = interaction.guild.id;
    const index = interaction.options.getInteger('번호');
    const queueInfo = getQueueInfo(guildId);

    if (queueInfo.songs.length <= 1) {
      return interaction.reply({
        content: '📭 대기열에 제거할 곡이 없습니다.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (index < 1 || index >= queueInfo.songs.length) {
      return interaction.reply({
        content: `❌ 유효한 번호를 입력해주세요. (1~${queueInfo.songs.length - 1})`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const removed = removeSong(guildId, index);
    if (!removed) {
      return interaction.reply({
        content: '❌ 곡을 제거할 수 없습니다.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.reply({
      content: `🗑️ 대기열 ${index}번 **${removed.title}**을(를) 제거했습니다.`,
    });
  },

  async handlePause(interaction) {
    const guildId = interaction.guild.id;
    const queueInfo = getQueueInfo(guildId);
    if (!queueInfo.playing) {
      return interaction.reply({ content: '❌ 현재 재생 중인 곡이 없습니다.', flags: MessageFlags.Ephemeral });
    }
    if (queueInfo.paused) {
      return interaction.reply({ content: '⏸️ 이미 일시정지 상태입니다.', flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply();
    const res = await pause(guildId);
    if (!res.ok) {
      return interaction.editReply({ content: '❌ 일시정지할 수 있는 재생 상태가 아닙니다.' });
    }

    await interaction.editReply({ content: '⏸️ 일시정지되었습니다.' });
  },

  async handleResume(interaction) {
    const guildId = interaction.guild.id;
    const queueInfo = getQueueInfo(guildId);
    if (!queueInfo.playing) {
      return interaction.reply({ content: '❌ 현재 재생 중인 곡이 없습니다.', flags: MessageFlags.Ephemeral });
    }
    if (!queueInfo.paused) {
      return interaction.reply({
        content: '▶️ 이미 재생 중입니다. (소리가 안 나면 `/음악 스킵` 또는 `/음악 정지` 후 다시 재생해보세요)',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();
    const res = await resume(guildId);
    if (!res.ok) {
      return interaction.editReply({ content: '❌ 다시 재생할 수 있는 일시정지 상태가 아닙니다.' });
    }

    await interaction.editReply({ content: '▶️ 다시 재생합니다.' });
  },
};

/**
 * 총 재생 시간 포맷
 */
function formatTotalDuration(seconds) {
  if (!seconds) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  if (h > 0) {
    return `${h}시간 ${m}분`;
  }
  return `${m}분 ${s}초`;
}
