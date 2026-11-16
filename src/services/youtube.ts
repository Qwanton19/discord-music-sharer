import YTMusic from 'ytmusic-api';
import { Song } from '../types';

let ytMusic: YTMusic | null = null;
let initPromise: Promise<void> | null = null;
let isInitialized = false;

async function initializeClient(): Promise<void> {
  if (isInitialized) return;
  
  if (!initPromise) {
    initPromise = (async () => {
      try {
        console.log('Initializing YouTube Music client...');
        ytMusic = new YTMusic();
        await ytMusic.initialize();
        isInitialized = true;
        console.log('YouTube Music client initialized successfully');
      } catch (error) {
        console.error('Failed to initialize YouTube Music client:', error);
        ytMusic = null;
        isInitialized = false;
      }
    })();
  }
  
  await initPromise;
}

initializeClient();

async function getClient(): Promise<YTMusic | null> {
  if (!isInitialized) await initializeClient();
  return ytMusic;
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

// Exact title matches first so variants (live, remix) don't win the merge
function exactTitlesFirst(songs: Song[], songTitle: string): Song[] {
  const target = normalizeText(songTitle);
  return [...songs].sort((a, b) =>
    Number(normalizeText(b.title) === target) - Number(normalizeText(a.title) === target)
  );
}

function titleMatches(title1: string, title2: string): boolean {
  const t1 = normalizeText(title1);
  const t2 = normalizeText(title2);
  return t1 === t2 || t1.includes(t2) || t2.includes(t1);
}

function parseArtist(track: any): string {
  if (track.artist) {
    if (typeof track.artist === 'string') return track.artist;
    if (track.artist.name) return track.artist.name;
    if (Array.isArray(track.artist)) {
      return track.artist.map((a: any) => a.name || a).join(', ');
    }
  }
  
  if (track.artists) {
    if (typeof track.artists === 'string') return track.artists;
    if (Array.isArray(track.artists)) {
      return track.artists.map((a: any) => {
        if (typeof a === 'string') return a;
        if (a?.name) return a.name;
        return String(a);
      }).join(', ');
    }
  }
  
  const title = track.name || track.title || '';
  if (title.includes(' - ')) {
    const parts = title.split(' - ');
    if (parts.length >= 2) return parts[1].trim();
  }
  
  return 'Unknown Artist';
}

function artistContains(trackArtist: string, searchArtist: string): boolean {
  const a1 = normalizeText(trackArtist);
  const a2 = normalizeText(searchArtist);
  if (!a1 || !a2) return false;
  return a1 === a2 || a1.includes(a2) || a2.includes(a1);
}

function mapTrack(track: any): Song {
  const title = track.name || track.title || 'Unknown Title';
  const artist = parseArtist(track);
  const videoId = track.videoId || track.id;

  let url = track.url;
  if (!url && videoId) {
    url = `https://music.youtube.com/watch?v=${videoId}`;
  } else if (url && !url.startsWith('http')) {
    url = `https://music.youtube.com${url}`;
  }

  return {
    title,
    artist,
    album: track.album?.name || track.album,
    albumArt: track.thumbnails?.[0]?.url || track.thumbnail,
    youtubeMusicUrl: url
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timeout`)), ms))
  ]);
}

// Unfiltered song search, falling back to videos; callers pick the best match
export async function searchYouTubeCandidates(query: string, limit: number = 10): Promise<Song[]> {
  try {
    const client = await getClient();
    if (!client) return [];

    const songs = await withTimeout(client.searchSongs(query), 5000, 'YouTube Music song search').catch(() => []);
    const videos = await withTimeout(client.searchVideos(query), 5000, 'YouTube Music video search').catch(() => []);

    return [...songs.slice(0, limit), ...videos.slice(0, limit)].map(mapTrack);
  } catch (error) {
    console.error('YouTube Music candidate search error:', error);
    return [];
  }
}

export async function getYouTubeSong(videoId: string): Promise<Song | null> {
  const client = await getClient();
  if (client) {
    try {
      const song = await withTimeout(client.getSong(videoId), 5000, 'YouTube Music song lookup');
      return mapTrack(song);
    } catch (error) {
      console.log(`YouTube Music: getSong failed for ${videoId}, trying oEmbed`);
    }
  }

  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`);
    if (!response.ok) return null;

    const data = await response.json() as { title: string; author_name: string; thumbnail_url?: string };
    let title = data.title;
    let artist = data.author_name.replace(/ - Topic$/, '');

    // Music videos are often titled "Artist - Song"
    if (title.includes(' - ') && !data.author_name.endsWith(' - Topic')) {
      const [left, ...rest] = title.split(' - ');
      artist = left.trim();
      title = rest.join(' - ').trim();
    }

    return {
      title,
      artist,
      albumArt: data.thumbnail_url,
      youtubeMusicUrl: `https://music.youtube.com/watch?v=${videoId}`
    };
  } catch (error) {
    console.error('YouTube oEmbed lookup error:', error);
    return null;
  }
}

export async function searchYouTubeMusic(query: string, songTitle?: string, artistName?: string, limit: number = 10): Promise<Song[]> {
  try {
    const client = await getClient();
    if (!client) return [];

    if (artistName && songTitle) {
      try {
        const artists = await client.searchArtists(artistName);
        const artist = artists.find((a: any) => artistContains(a.name, artistName));
        
        if (artist) {
          console.log(`YouTube Music: Found artist "${artist.name}" with ID ${artist.artistId}`);
          const songs = await client.getArtistSongs(artist.artistId);
          console.log(`YouTube Music: Artist has ${songs.length} songs`);
          
          const matchingSongs = songs.filter((s: any) => titleMatches(s.name || s.title, songTitle));
          console.log(`YouTube Music: Found ${matchingSongs.length} matching songs for "${songTitle}"`);
          
          if (matchingSongs.length > 0) {
            const mappedSongs = exactTitlesFirst(matchingSongs.map(mapTrack), songTitle).slice(0, limit);
            
            return mappedSongs;
          }
        }
      } catch (artistError) {
        console.log(`YouTube Music: Artist search failed, falling back to song search`);
      }
    }

    const searchPromise = client.searchSongs(query);
    const timeoutPromise = new Promise<null>((_, reject) => 
      setTimeout(() => reject(new Error('YouTube Music search timeout')), 5000)
    );

    const results = await Promise.race([searchPromise, timeoutPromise]) as any[];

    if (!results || !Array.isArray(results)) {
      console.log(`YouTube Music: No results returned`);
      return [];
    }

    console.log(`YouTube Music: searchSongs() returned ${results.length} results`);

    const mappedSongs = results.map(mapTrack);
    
    console.log(`YouTube Music: Before filter:`, mappedSongs.slice(0, 5).map(s => `"${s.title}" by ${s.artist}`));
    
    const filtered = mappedSongs.filter(song => {
      const titleMatch = !songTitle || titleMatches(song.title, songTitle);
      const artistMatch = !artistName || artistContains(song.artist, artistName);
      return titleMatch && artistMatch;
    });
    
    console.log(`YouTube Music found ${filtered.length} songs for "${query}"`);

    return exactTitlesFirst(filtered, songTitle || query).slice(0, limit);
  } catch (error) {
    console.error('YouTube Music search error:', error);
    return [];
  }
}
