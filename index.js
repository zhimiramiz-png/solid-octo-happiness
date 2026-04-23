require('dotenv').config();
const fs = require('fs');
const path = require('path');
const ytdl = require('ytdl-core');
const { Client, GatewayIntentBits, PermissionsBitField, SlashCommandBuilder, REST, Routes } = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    VoiceConnectionStatus,
    StreamType,
} = require('@discordjs/voice');

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
    ],
});

let voiceConnection = null;
const audioPlayer = createAudioPlayer();
let stayConnected = true; // 24/7 mode enabled by default
let designatedChannelId = process.env.VOICE_CHANNEL_ID; // Set this in .env
let currentGuild = null;
let musicQueue = [];
let currentTrack = null;
let isSilentMode = false;

// Logging function
function log(message) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] ${message}`);
}

function buildAudioResource(source) {
    if (ytdl.validateURL(source)) {
        const stream = ytdl(source, {
            filter: 'audioonly',
            quality: 'highestaudio',
            highWaterMark: 1 << 25,
        });
        return createAudioResource(stream, {
            inputType: StreamType.Arbitrary,
            inlineVolume: true,
        });
    }

    const filePath = path.isAbsolute(source) ? source : path.resolve(__dirname, source);
    if (!fs.existsSync(filePath)) {
        throw new Error('Audio file not found: ' + source);
    }

    return createAudioResource(fs.createReadStream(filePath), {
        inputType: StreamType.Arbitrary,
        inlineVolume: true,
    });
}

function setupAudioPlayer() {
    audioPlayer.on(AudioPlayerStatus.Idle, () => {
        if (musicQueue.length > 0) {
            playNextTrack();
            return;
        }

        currentTrack = null;
        if (stayConnected) {
            playSilentAudio();
            return;
        }

        log('Audio player idle with no queue and 24/7 mode off.');
    });

    audioPlayer.on(AudioPlayerStatus.Playing, () => {
        if (currentTrack) {
            log(`Now playing: ${currentTrack.title}`);
        }
    });

    audioPlayer.on('error', (error) => {
        log(`Audio player error: ${error.message}`);
        setTimeout(() => {
            if (musicQueue.length > 0) {
                playNextTrack();
            } else if (stayConnected) {
                playSilentAudio();
            }
        }, 5000);
    });
}

function getTrackTitle(source) {
    if (ytdl.validateURL(source)) {
        return source;
    }
    return path.basename(source);
}

async function joinVoiceChannelFunc(guild, channelId) {
    try {
        const channel = guild.channels.cache.get(channelId);
        if (!channel || channel.type !== 2) {
            log('Invalid voice channel');
            return false;
        }

        voiceConnection = joinVoiceChannel({
            channelId: channel.id,
            guildId: guild.id,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf: false,
            selfMute: false,
        });

        voiceConnection.subscribe(audioPlayer);

        voiceConnection.on(VoiceConnectionStatus.Ready, () => {
            log(`Connected to voice channel: ${channel.name}`);
            if (!currentTrack) {
                playSilentAudio();
            }
        });

        voiceConnection.on(VoiceConnectionStatus.Disconnected, async () => {
            log('Voice connection disconnected');
            if (stayConnected) {
                log('Attempting to reconnect...');
                setTimeout(() => joinVoiceChannelFunc(guild, channelId), 5000);
            }
        });

        voiceConnection.on(VoiceConnectionStatus.Error, (error) => {
            log(`Voice connection error: ${error.message}`);
            if (stayConnected) {
                setTimeout(() => joinVoiceChannelFunc(guild, channelId), 5000);
            }
        });

        currentGuild = guild;
        return true;
    } catch (error) {
        log(`Error joining voice channel: ${error.message}`);
        return false;
    }
}

function leaveVoiceChannel() {
    if (voiceConnection) {
        voiceConnection.destroy();
        voiceConnection = null;
        currentTrack = null;
        musicQueue = [];
        log('Left voice channel');
    }
}

function playSilentAudio() {
    if (!voiceConnection || !stayConnected) return;

    const silentPath = path.resolve(__dirname, 'silent.mp3');
    if (!fs.existsSync(silentPath)) {
        log('Missing silent.mp3. Create it with generate_silent.js');
        return;
    }

    try {
        const resource = createAudioResource(fs.createReadStream(silentPath), {
            inputType: StreamType.Arbitrary,
            inlineVolume: true,
        });
        resource.volume.setVolume(0.01);
        isSilentMode = true;
        currentTrack = null;
        audioPlayer.play(resource);
        log('Playing silent audio to keep connection alive');
    } catch (error) {
        log(`Error playing silent audio: ${error.message}`);
    }
}

function playNextTrack() {
    if (!voiceConnection) return;
    if (musicQueue.length === 0) {
        currentTrack = null;
        playSilentAudio();
        return;
    }

    const nextTrack = musicQueue.shift();
    currentTrack = nextTrack;
    isSilentMode = false;

    try {
        const resource = buildAudioResource(nextTrack.source);
        resource.volume.setVolume(1.0);
        audioPlayer.play(resource);
        log(`Playing track: ${nextTrack.title}`);
    } catch (error) {
        log(`Failed to play track: ${error.message}`);
        currentTrack = null;
        playNextTrack();
    }
}

function enqueueTrack(source) {
    const track = {
        source,
        title: getTrackTitle(source),
    };
    musicQueue.push(track);
    log(`Track queued: ${track.title}`);
    return track;
}

function stopMusic() {
    musicQueue = [];
    currentTrack = null;
    isSilentMode = false;
    audioPlayer.stop();
}

function hasAdminPermissions(member) {
    return member?.permissions.has(PermissionsBitField.Flags.Administrator);
}

setupAudioPlayer();

async function registerCommands() {
    const commands = [
        new SlashCommandBuilder().setName('join').setDescription('Join the voice channel'),
        new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
        new SlashCommandBuilder().setName('stay').setDescription('Enable 24/7 mode'),
        new SlashCommandBuilder().setName('unstay').setDescription('Disable 24/7 mode'),
        new SlashCommandBuilder().setName('status').setDescription('Show current status'),
        new SlashCommandBuilder().setName('play').setDescription('Play a YouTube URL or local audio file').addStringOption(option => option.setName('source').setDescription('YouTube URL or local file path').setRequired(true)),
        new SlashCommandBuilder().setName('stop').setDescription('Stop playback'),
        new SlashCommandBuilder().setName('pause').setDescription('Pause playback'),
        new SlashCommandBuilder().setName('resume').setDescription('Resume playback'),
        new SlashCommandBuilder().setName('skip').setDescription('Skip current track'),
        new SlashCommandBuilder().setName('queue').setDescription('Show the music queue'),
        new SlashCommandBuilder().setName('help').setDescription('Show available commands'),
    ].map(command => command.toJSON());

    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    try {
        log('Registering slash commands...');
        await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: commands });
        log('Slash commands registered.');
    } catch (error) {
        log(`Error registering commands: ${error.message}`);
    }
}

client.once('ready', async () => {
    log(`Bot logged in as ${client.user.tag}`);
    await registerCommands();

    if (designatedChannelId && stayConnected) {
        const guild = client.guilds.cache.first();
        if (guild) {
            log('Auto-joining voice channel on startup...');
            await joinVoiceChannelFunc(guild, designatedChannelId);
        }
    }
});

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (!hasAdminPermissions(interaction.member)) {
        return interaction.reply({ content: 'You need Administrator permissions to use bot commands.', ephemeral: true });
    }

    const command = interaction.commandName;

    switch (command) {
        case 'join':
            if (!designatedChannelId) {
                return interaction.reply({ content: 'Voice channel not configured. Set VOICE_CHANNEL_ID in .env', ephemeral: true });
            }
            if (voiceConnection) {
                return interaction.reply({ content: 'Already connected to voice channel.', ephemeral: true });
            }
            if (await joinVoiceChannelFunc(interaction.guild, designatedChannelId)) {
                return interaction.reply('Joined voice channel.');
            }
            return interaction.reply({ content: 'Failed to join voice channel.', ephemeral: true });

        case 'leave':
            if (!voiceConnection) {
                return interaction.reply({ content: 'Not connected to any voice channel.', ephemeral: true });
            }
            leaveVoiceChannel();
            return interaction.reply('Left voice channel.');

        case 'stay':
            stayConnected = true;
            if (!voiceConnection && designatedChannelId) {
                await joinVoiceChannelFunc(interaction.guild, designatedChannelId);
            }
            return interaction.reply('24/7 mode enabled.');

        case 'unstay':
            stayConnected = false;
            return interaction.reply('24/7 mode disabled.');

        case 'status': {
            const status = stayConnected ? 'enabled' : 'disabled';
            const connected = voiceConnection ? 'connected' : 'disconnected';
            const playing = currentTrack ? `playing: ${currentTrack.title}` : isSilentMode ? 'playing silent audio' : 'idle';
            return interaction.reply(`24/7 mode: ${status}\nVoice status: ${connected}\nAudio status: ${playing}\nQueue: ${musicQueue.length}`);
        }

        case 'play': {
            const source = interaction.options.getString('source');
            if (!source) {
                return interaction.reply({ content: 'Usage: /play <YouTube URL or local filename>', ephemeral: true });
            }
            if (!voiceConnection) {
                await joinVoiceChannelFunc(interaction.guild, designatedChannelId);
            }
            const track = enqueueTrack(source);
            if (!currentTrack || isSilentMode) {
                playNextTrack();
                return interaction.reply(`Now playing: ${track.title}`);
            }
            return interaction.reply(`Added to queue: ${track.title}`);
        }

        case 'stop':
            if (!voiceConnection) {
                return interaction.reply({ content: 'Not connected to a voice channel.', ephemeral: true });
            }
            stopMusic();
            if (stayConnected) {
                playSilentAudio();
            }
            return interaction.reply('Playback stopped.');

        case 'pause':
            if (!voiceConnection || !currentTrack) {
                return interaction.reply({ content: 'No track is currently playing.', ephemeral: true });
            }
            audioPlayer.pause();
            return interaction.reply('Playback paused.');

        case 'resume':
            if (!voiceConnection || !currentTrack) {
                return interaction.reply({ content: 'No track to resume.', ephemeral: true });
            }
            audioPlayer.unpause();
            return interaction.reply('Playback resumed.');

        case 'skip':
            if (!voiceConnection || !currentTrack) {
                return interaction.reply({ content: 'No track is currently playing.', ephemeral: true });
            }
            audioPlayer.stop();
            return interaction.reply('Skipped current track.');

        case 'queue': {
            if (musicQueue.length === 0) {
                return interaction.reply('The queue is empty.');
            }
            const description = musicQueue.map((track, index) => `${index + 1}. ${track.title}`).join('\n');
            return interaction.reply(`Queue:\n${description}`);
        }

        case 'help':
            return interaction.reply('Commands: /join, /leave, /stay, /unstay, /status, /play <url|file>, /stop, /pause, /resume, /skip, /queue');

        default:
            return interaction.reply({ content: 'Unknown command. Available: /join, /leave, /stay, /unstay, /status, /play, /stop, /pause, /resume, /skip, /queue, /help', ephemeral: true });
    }
});

client.on('voiceStateUpdate', (oldState, newState) => {
    if (oldState.member?.id === client.user.id && !newState.channelId && stayConnected && designatedChannelId) {
        log('Bot was disconnected from voice, attempting to reconnect...');
        setTimeout(() => joinVoiceChannelFunc(currentGuild, designatedChannelId), 5000);
    }
});

client.on('error', (error) => {
    log(`Client error: ${error.message}`);
});

process.on('unhandledRejection', (error) => {
    log(`Unhandled promise rejection: ${error.message}`);
});

process.on('uncaughtException', (error) => {
    log(`Uncaught exception: ${error.message}`);
    process.exit(1);
});

if (!process.env.DISCORD_TOKEN) {
    console.error('DISCORD_TOKEN not found in .env file');
    process.exit(1);
}

if (!process.env.CLIENT_ID) {
    console.error('CLIENT_ID not found in .env file');
    process.exit(1);
}

if (!designatedChannelId) {
    console.error('VOICE_CHANNEL_ID not found in .env file');
    process.exit(1);
}

client.login(process.env.DISCORD_TOKEN);

// Get guild state
function getGuildState(guildId) {
  return botState.get(guildId) || initGuildState(guildId);
}

client.on('ready', async () => {
  console.log(`✅ Bot logged in as ${client.user.tag}`);
  
  // Register slash commands globally
  const commands = [
    new SlashCommandBuilder()
      .setName('join')
      .setDescription('Join the voice channel'),
    new SlashCommandBuilder()
      .setName('leave')
      .setDescription('Leave the voice channel'),
    new SlashCommandBuilder()
      .setName('stay')
      .setDescription('Enable 24/7 mode'),
    new SlashCommandBuilder()
      .setName('unstay')
      .setDescription('Disable 24/7 mode'),
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('Show current bot status'),
  ];

  try {
    console.log('Registering slash commands...');
    await client.application.commands.set(commands);
    console.log('✅ Slash commands registered');
  } catch (error) {
    console.error('Error registering commands:', error);
  }
});

// Slash command interactions
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const guildId = interaction.guildId;
  const state = initGuildState(guildId);

  // Check for admin permission
  if (!interaction.member.permissions.has('Administrator')) {
    return interaction.reply({
      content: '❌ You need Administrator permissions to use this command.',
      ephemeral: true,
    });
  }

  try {
    switch (interaction.commandName) {
      case 'join':
        await handleJoin(interaction, state);
        break;
      case 'leave':
        await handleLeave(interaction, state);
        break;
      case 'stay':
        await handleStay(interaction, state);
        break;
      case 'unstay':
        await handleUnstay(interaction, state);
        break;
      case 'status':
        await handleStatus(interaction, state);
        break;
      default:
        await interaction.reply('Unknown command');
    }
  } catch (error) {
    console.error(`Error handling ${interaction.commandName}:`, error);
    await interaction.reply({
      content: '❌ An error occurred while processing your command.',
      ephemeral: true,
    });
  }
});

// Message commands for music
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (!message.content.startsWith('!')) return;

  const guildId = message.guildId;
  const state = initGuildState(guildId);

  // Check for admin permission
  if (!message.member.permissions.has('Administrator')) {
    return message.reply('❌ You need Administrator permissions to use music commands.');
  }

  const args = message.content.slice(1).split(/ +/);
  const command = args.shift().toLowerCase();

  try {
    switch (command) {
      case 'play':
        await handlePlay(message, state, args.join(' '));
        break;
      case 'stop':
        await handleStop(message, state);
        break;
      case 'pause':
        await handlePause(message, state);
        break;
      case 'resume':
        await handleResume(message, state);
        break;
      case 'skip':
        await handleSkip(message, state);
        break;
      case 'queue':
        await handleQueue(message, state);
        break;
      case 'help':
        await handleHelp(message);
        break;
    }
  } catch (error) {
    console.error(`Error handling ${command}:`, error);
    message.reply('❌ An error occurred while processing your command.');
  }
});

// Join voice channel
async function handleJoin(interaction, state) {
  const voiceChannel = interaction.member?.voice?.channel;

  if (!voiceChannel) {
    return interaction.reply({
      content: '❌ You must be in a voice channel to use this command.',
      ephemeral: true,
    });
  }

  try {
    if (state.connection) {
      await state.connection.destroy();
    }

    state.lastChannelId = voiceChannel.id; // Track for auto-rejoin
    state.connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: interaction.guildId,
      adapterCreator: interaction.guild.voiceAdapterCreator,
      selfDeaf: false,
    });

    // Create player if not exists
    if (!state.player) {
      state.player = createAudioPlayer();
      state.connection.subscribe(state.player);
    }

    // Play silent audio to maintain connection
    await playSilentAudio(state);

    // Handle disconnection
    state.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(state.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(state.connection, VoiceConnectionStatus.Connected, 5_000),
        ]);
      } catch (error) {
        state.connection.destroy();
        state.connection = null;
        if (state.stay24_7) {
          console.log('Auto-reconnecting due to 24/7 mode...');
          setTimeout(() => rejoinChannel(interaction.guild, state), 5000);
        }
      }
    });

    await interaction.reply(`✅ Joined ${voiceChannel.name}`);
  } catch (error) {
    console.error('Error joining voice channel:', error);
    await interaction.reply('❌ Failed to join the voice channel.');
  }
}

// Leave voice channel
async function handleLeave(interaction, state) {
  if (!state.connection) {
    return interaction.reply({
      content: '❌ Bot is not in a voice channel.',
      ephemeral: true,
    });
  }

  state.connection.destroy();
  state.connection = null;
  state.stay24_7 = false;
  state.queue = [];
  state.isPlaying = false;

  await interaction.reply('✅ Left the voice channel.');
}

// Enable 24/7 mode
async function handleStay(interaction, state) {
  if (!state.connection) {
    return interaction.reply({
      content: '❌ Bot must be in a voice channel first. Use /join',
      ephemeral: true,
    });
  }

  state.stay24_7 = true;
  await interaction.reply('✅ 24/7 mode enabled. Bot will auto-reconnect if disconnected.');
}

// Disable 24/7 mode
async function handleUnstay(interaction, state) {
  state.stay24_7 = false;
  await interaction.reply('✅ 24/7 mode disabled.');
}

// Show status
async function handleStatus(interaction, state) {
  const embed = new EmbedBuilder()
    .setColor('#0099ff')
    .setTitle('Bot Status')
    .addFields(
      { name: 'Connected', value: state.connection ? '✅ Yes' : '❌ No', inline: true },
      { name: '24/7 Mode', value: state.stay24_7 ? '✅ Enabled' : '❌ Disabled', inline: true },
      { name: 'Now Playing', value: state.currentTrack ? state.currentTrack.title : 'Nothing', inline: true },
      { name: 'Queue Length', value: state.queue.length.toString(), inline: true },
      { name: 'Player Status', value: state.isPlaying ? '▶️ Playing' : state.isPaused ? '⏸️ Paused' : '⏹️ Stopped' }
    );

  await interaction.reply({ embeds: [embed] });
}

// Play audio
async function handlePlay(message, state, query) {
  if (!state.connection) {
    return message.reply('❌ Bot must be in a voice channel first. Use !join');
  }

  if (!query) {
    return message.reply('❌ Please provide a YouTube URL or search query.');
  }

  try {
    message.reply(`🔍 Searching for: ${query}`);

    let url = query;
    if (!query.startsWith('http')) {
      // Assume it's a YouTube search or file
      if (fs.existsSync(query)) {
        url = query;
      } else {
        // Try as YouTube URL
        url = query;
      }
    }

    state.queue.push({ title: query.slice(0, 50), url });
    message.reply(`✅ Added to queue: ${query.slice(0, 50)}`);

    if (!state.isPlaying) {
      await playNextTrack(state);
    }
  } catch (error) {
    console.error('Error playing audio:', error);
    message.reply('❌ Failed to play audio.');
  }
}

// Play next track in queue
async function playNextTrack(state) {
  if (state.queue.length === 0 || !state.connection) {
    state.isPlaying = false;
    state.currentTrack = null;
    await playSilentAudio(state);
    return;
  }

  try {
    const track = state.queue.shift();
    state.currentTrack = track;
    state.isPlaying = true;

    let resource;

    if (track.url.startsWith('http')) {
      // YouTube video
      const stream = ytdl(track.url, { quality: 'lowest' });
      resource = createAudioResource(stream, { inlineVolume: true });
    } else if (fs.existsSync(track.url)) {
      // Local file
      resource = createAudioResource(fs.createReadStream(track.url), { inlineVolume: true });
    } else {
      // Try as YouTube search
      const stream = ytdl(track.url, { quality: 'lowest' });
      resource = createAudioResource(stream, { inlineVolume: true });
    }

    resource.volume.setVolume(state.volume);
    state.player.play(resource);

    state.player.once(AudioPlayerStatus.Idle, () => {
      playNextTrack(state);
    });
  } catch (error) {
    console.error('Error playing track:', error);
    state.currentTrack = null;
    state.isPlaying = false;
    playNextTrack(state);
  }
}

// Stop playback
async function handleStop(message, state) {
  state.queue = [];
  state.currentTrack = null;
  state.isPlaying = false;
  state.isPaused = false;
  state.player.stop();

  await playSilentAudio(state);
  message.reply('✅ Playback stopped.');
}

// Pause playback
async function handlePause(message, state) {
  if (!state.isPlaying) {
    return message.reply('❌ Nothing is playing.');
  }

  state.player.pause();
  state.isPaused = true;
  message.reply('⏸️ Playback paused.');
}

// Resume playback
async function handleResume(message, state) {
  if (!state.isPaused) {
    return message.reply('❌ Nothing is paused.');
  }

  state.player.unpause();
  state.isPaused = false;
  message.reply('▶️ Playback resumed.');
}

// Skip track
async function handleSkip(message, state) {
  if (!state.isPlaying) {
    return message.reply('❌ Nothing is playing.');
  }

  state.currentTrack = null;
  state.isPlaying = false;
  state.player.stop();

  message.reply('⏭️ Skipped to next track.');
}

// Show queue
async function handleQueue(message, state) {
  if (state.queue.length === 0) {
    const embed = new EmbedBuilder()
      .setColor('#0099ff')
      .setTitle('Queue')
      .setDescription('Queue is empty.');

    return message.reply({ embeds: [embed] });
  }

  const queueList = state.queue
    .slice(0, 10)
    .map((track, i) => `${i + 1}. ${track.title}`)
    .join('\n');

  const embed = new EmbedBuilder()
    .setColor('#0099ff')
    .setTitle('Queue')
    .setDescription(queueList)
    .setFooter({ text: `${state.queue.length} tracks in queue` });

  message.reply({ embeds: [embed] });
}

// Show help
async function handleHelp(message) {
  const embed = new EmbedBuilder()
    .setColor('#0099ff')
    .setTitle('Bot Commands')
    .addFields(
      { name: 'Slash Commands (Admin Only)', value: '`/join` - Join voice channel\n`/leave` - Leave voice channel\n`/stay` - Enable 24/7 mode\n`/unstay` - Disable 24/7 mode\n`/status` - Show bot status' },
      { name: 'Music Commands (Admin Only)', value: '`!play <url|file>` - Play YouTube URL or local file\n`!stop` - Stop playback\n`!pause` - Pause playback\n`!resume` - Resume playback\n`!skip` - Skip to next track\n`!queue` - Show music queue\n`!help` - Show this message' }
    );

  message.reply({ embeds: [embed] });
}

// Play silent audio to maintain connection
async function playSilentAudio(state) {
  try {
    const silentPath = path.join(__dirname, 'silent.mp3');
    if (fs.existsSync(silentPath)) {
      const resource = createAudioResource(fs.createReadStream(silentPath), { inlineVolume: true });
      resource.volume.setVolume(0.01); // Very quiet
      state.player.play(resource);
    }
  } catch (error) {
    console.error('Error playing silent audio:', error);
  }
}

// Rejoin channel for 24/7 mode
async function rejoinChannel(guild, state) {
  try {
    if (!state.stay24_7) return;

    const guildId = guild.id;
    const attempts = reconnectAttempts.get(guildId) || 0;

    // Max 5 reconnection attempts with exponential backoff
    if (attempts > 5) {
      console.warn(`⚠️ Max reconnection attempts reached for guild ${guildId}`);
      state.stay24_7 = false;
      return;
    }

    reconnectAttempts.set(guildId, attempts + 1);

    const voiceChannelId = state.lastChannelId || process.env.VOICE_CHANNEL_ID;
    if (!voiceChannelId) {
      console.error(`❌ No voice channel ID configured for guild ${guildId}`);
      return;
    }

    const voiceChannel = await guild.channels.fetch(voiceChannelId).catch(() => null);
    if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
      console.error(`❌ Voice channel not found for guild ${guildId}`);
      return;
    }

    if (state.connection) {
      try {
        await state.connection.destroy();
      } catch (e) {
        console.warn('Warning destroying previous connection:', e.message);
      }
    }

    state.connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
    });

    if (!state.player) {
      state.player = createAudioPlayer();
      state.connection.subscribe(state.player);
    }

    // Setup disconnection handler
    state.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(state.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(state.connection, VoiceConnectionStatus.Connected, 5_000),
        ]);
        reconnectAttempts.set(guildId, 0); // Reset on successful reconnect
      } catch (error) {
        state.connection.destroy();
        state.connection = null;
        if (state.stay24_7) {
          const delay = Math.min(1000 * Math.pow(2, attempts), 30000); // Exponential backoff, max 30s
          console.log(`🔄 Retrying rejoin in ${delay}ms for guild ${guildId}...`);
          setTimeout(() => rejoinChannel(guild, state), delay);
        }
      }
    });

    await playSilentAudio(state);
    console.log(`✅ Rejoined ${voiceChannel.name} for guild ${guildId}`);
  } catch (error) {
    console.error(`Error rejoining channel for guild ${guild.id}:`, error);
  }
}

// Helper function
async function entersState(connection, targetStatus, timeout) {
  return new Promise((resolve, reject) => {
    const handler = () => {
      clearTimeout(abortHandler);
      resolve();
    };

    const abortHandler = setTimeout(() => {
      connection.removeListener(VoiceConnectionStatus.Ready, handler);
      connection.removeListener(VoiceConnectionStatus.Disconnected, handler);
      reject(new Error(`Did not enter ${targetStatus} within ${timeout}ms`));
    }, timeout);

    connection.once(targetStatus, handler);
  });
}

// Graceful shutdown handler for serverless environments
async function gracefulShutdown(signal) {
  console.log(`\n${signal} received. Gracefully shutting down...`);
  
  try {
    // Disconnect from all voice channels
    for (const [guildId, state] of botState.entries()) {
      if (state.connection) {
        try {
          state.connection.destroy();
          console.log(`✅ Disconnected from guild ${guildId}`);
        } catch (e) {
          console.warn(`Warning disconnecting from guild ${guildId}:`, e.message);
        }
      }
    }

    // Logout from Discord
    await client.destroy();
    console.log('✅ Discord client destroyed');
    
    process.exit(0);
  } catch (error) {
    console.error('Error during shutdown:', error);
    process.exit(1);
  }
}

// Handle termination signals for serverless/hosting environments
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception:', error);
  gracefulShutdown('uncaughtException');
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
});

client.login(process.env.DISCORD_TOKEN);
