import express from 'express';
import { verifyKey } from 'discord-interactions';
import { InteractionType, InteractionResponseType, MessageFlags } from 'discord-api-types/v10';
import { searchSong, searchFromLinkedSong, isRealLink } from './music-search';
import { resolveLink, isLink } from './link-resolver';
import { getAccessToken } from './services/spotify';
import { buildSongEmbed, buildSelectionMessage, buildNoResultsMessage, buildServiceUnavailableMessage } from './embeds';
import { Song, MusicService } from './types';
import 'dotenv/config';

const app = express();

app.use(express.json({ verify: (req: any, res, buf) => {
  req.rawBody = buf;
}}));

async function verifyDiscordRequest(req: any): Promise<boolean> {
  const signature = req.get('X-Signature-Ed25519');
  const timestamp = req.get('X-Signature-Timestamp');
  
  if (!signature || !timestamp) return false;
  
  const publicKey = process.env.DISCORD_PUBLIC_KEY;
  if (!publicKey) return false;
  
  const body = req.rawBody?.toString('utf8') || JSON.stringify(req.body);
  
  return verifyKey(body, signature, timestamp, publicKey);
}

function getUsername(interaction: any): string {
  if (interaction.user) {
    if (interaction.user.global_name) return interaction.user.global_name;
    if (interaction.user.username) return interaction.user.username;
  }
  
  if (interaction.member?.user) {
    if (interaction.member.user.global_name) return interaction.member.user.global_name;
    if (interaction.member.user.username) return interaction.member.user.username;
  }
  
  console.error('Could not extract username from interaction:', JSON.stringify(interaction));
  return 'A user';
}

app.post('/interactions', async (req, res) => {
  if (!await verifyDiscordRequest(req)) {
    res.status(401).send('Invalid request signature');
    return;
  }

  const interaction = req.body;

  if (interaction.type === InteractionType.Ping) {
    res.json({ type: InteractionResponseType.Pong });
    return;
  }

  if (interaction.type === InteractionType.ApplicationCommand) {
    const { data } = interaction;
    const username = getUsername(interaction);

    if (data?.name === 'sharemusic') {
      await handleShareMusic(interaction, username, res);
      return;
    }

    res.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: 'Unknown command', flags: MessageFlags.Ephemeral }
    });
    return;
  }

  if (interaction.type === InteractionType.MessageComponent) {
    const { data } = interaction;
    
    if (data?.custom_id?.startsWith('select_')) {
      await handleSongSelection(interaction, data.custom_id, res);
      return;
    }
  }

  res.status(400).send('Unhandled interaction type');
});

async function handleShareMusic(interaction: any, username: string, res: any) {
  const { data, channel_id } = interaction;
  const chatData = data as { options?: Array<{ name: string; value: string }> };
  const options = chatData?.options || [];

  let songTitle = '';
  let artistName: string | undefined;
  let service = 'all';

  for (const opt of options) {
    if (opt.name === 'song') songTitle = opt.value;
    if (opt.name === 'artist') artistName = opt.value;
    if (opt.name === 'service') service = opt.value;
  }

  const token = interaction.token;
  const appId = process.env.DISCORD_APP_ID;
  const pastedLink = isLink(songTitle);

  if (!pastedLink && !artistName) {
    res.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: '❌ Add an artist, or paste a Spotify, Apple Music, YouTube Music, or Tidal song link.',
        flags: MessageFlags.Ephemeral
      }
    });
    return;
  }

  // Acknowledge right away so slow searches never hit Discord's 3 second limit
  res.json({ type: InteractionResponseType.DeferredChannelMessageWithSource });

  try {
    let songs: Song[];

    if (pastedLink) {
      const resolved = await resolveLink(songTitle);
      if (!resolved) {
        await replyEphemeral(appId, token, {
          content: "❌ Couldn't read that link. Make sure it's a Spotify, Apple Music, YouTube Music, or Tidal song link."
        });
        return;
      }
      songs = [await searchFromLinkedSong(resolved.song, resolved.service)];
    } else {
      songs = await searchSong(songTitle, artistName);
    }

    if (songs.length === 0) {
      await replyEphemeral(appId, token, buildNoResultsMessage(`${songTitle}${artistName ? ` by ${artistName}` : ''}`));
      return;
    }

    if (service !== 'all') {
      const song = songs[0];
      const hasServiceLink = getServiceLink(song, service);

      if (!hasServiceLink) {
        await replyEphemeral(appId, token, buildServiceUnavailableMessage(song, service as MusicService));
        return;
      }
    }

    if (songs.length === 1 || (artistName && songs.length > 0)) {
      const song = songs[0];
      const response = buildSongEmbed(song, username);

      await editOriginalResponse(appId, token, {
        content: `🎵 **${username}** shared a song!`,
        ...response
      });
      return;
    }

    const selectionMessage = buildSelectionMessage(songs.slice(0, 3), username, channel_id || '', token);
    await deleteOriginalResponse(appId, token);
    await sendEphemeralFollowUp(token, appId, selectionMessage);

  } catch (error) {
    console.error('Error in handleShareMusic:', error);
    await replyEphemeral(appId, token, {
      content: 'An error occurred while searching for songs. Please try again.'
    }).catch(e => console.error('Failed to send error message:', e));
  }
}

async function handleSongSelection(interaction: any, customId: string, res: any) {
  const parts = customId.split('_');
  
  if (parts.length < 5) {
    res.json({
      type: InteractionResponseType.UpdateMessage,
      data: { content: 'Invalid selection', components: [] }
    });
    return;
  }

  const index = parseInt(parts[1]);
  const title = decodeURIComponent(parts[2]);
  const artist = decodeURIComponent(parts[3]);
  const channelId = parts[4];
  const originalToken = parts[5];
  const token = interaction.token;
  const appId = process.env.DISCORD_APP_ID;
  const username = getUsername(interaction);

  res.json({
    type: InteractionResponseType.UpdateMessage,
    data: {
      content: `📤 Song shared! See message below.`,
      embeds: [],
      components: []
    }
  });

  try {
    const songs = await searchSong(title, artist);
    const selectedSong = songs[index] || songs[0];

    if (selectedSong) {
      const response = buildSongEmbed(selectedSong, username);
      await sendWebhookMessage(appId, originalToken, {
        content: `🎵 **${username}** shared a song!`,
        ...response
      });
    }
  } catch (error) {
    console.error('Error in handleSongSelection:', error);
  }
}

function getServiceLink(song: Song, service: string): string | undefined {
  if (!isRealLink(song, service as MusicService)) return undefined;
  switch (service) {
    case 'spotify': return song.spotifyUrl;
    case 'apple': return song.appleMusicUrl;
    case 'youtube': return song.youtubeMusicUrl;
    case 'tidal': return song.tidalUrl;
    default: return undefined;
  }
}

async function sendEphemeralFollowUp(token: string, appId: string | undefined, data: any) {
  const url = `https://discord.com/api/v10/webhooks/${appId}/${token}`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...data, flags: MessageFlags.Ephemeral })
  });
}

async function editOriginalResponse(appId: string | undefined, token: string, data: any) {
  const url = `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });

  if (!response.ok) {
    console.error('Edit original response failed:', response.status, await response.text());
  }
}

async function deleteOriginalResponse(appId: string | undefined, token: string) {
  const url = `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`;
  const response = await fetch(url, { method: 'DELETE' });

  if (!response.ok) {
    console.error('Delete original response failed:', response.status, await response.text());
  }
}

// The deferred reply is public, so swap it for a private message
async function replyEphemeral(appId: string | undefined, token: string, data: any) {
  await deleteOriginalResponse(appId, token);
  await sendEphemeralFollowUp(token, appId, data);
}

async function sendWebhookMessage(appId: string | undefined, token: string, data: any) {
  const url = `https://discord.com/api/v10/webhooks/${appId}/${token}`;
  console.log('Sending public webhook message...');
  
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });

  if (!response.ok) {
    console.error('Webhook message failed:', response.status, await response.text());
  }
}

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

const PORT = parseInt(process.env.PORT || '3000');
app.listen(PORT, () => {
  console.log(`Discord Music Sharer running on port ${PORT}`);
  getAccessToken().catch(e => console.error('Spotify warm-up failed:', e));
});

// Render's free tier sleeps after 15 minutes without traffic; pinging our own
// public URL keeps it awake so the first command after a quiet period works
const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL;
const KEEP_ALIVE_INTERVAL = 10 * 60 * 1000;

if (KEEP_ALIVE_URL) {
  setInterval(() => {
    fetch(`${KEEP_ALIVE_URL}/health`)
      .then(r => console.log(`Keep-alive ping: ${r.status}`))
      .catch(e => console.error('Keep-alive ping failed:', e));
  }, KEEP_ALIVE_INTERVAL);
}

export default app;
