import { Song } from '../types';

let cachedToken: { token: string; expiresAt: number } | null = null;

interface SpotifyTrack {
  name: string;
  artists: Array<{ name: string }>;
  album: { name: string; images: Array<{ url: string }> };
  external_ids?: { isrc?: string };
  external_urls: { spotify: string };
}

function mapTrack(track: SpotifyTrack): Song {
  return {
    title: track.name,
    artist: track.artists.map(a => a.name).join(', '),
    album: track.album.name,
    albumArt: track.album.images[0]?.url,
    isrc: track.external_ids?.isrc,
    spotifyUrl: track.external_urls.spotify
  };
}

export async function getAccessToken(): Promise<string> {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error('Spotify credentials not configured');
  }

  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }

  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    },
    body: 'grant_type=client_credentials'
  });

  if (!response.ok) {
    throw new Error(`Spotify auth failed: ${response.statusText}`);
  }

  const data = await response.json() as { access_token: string; expires_in: number };
  
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000
  };

  return data.access_token;
}

export async function searchSpotify(query: string, limit: number = 10): Promise<Song[]> {
  try {
    const token = await getAccessToken();
    const encodedQuery = encodeURIComponent(query);
    
    const response = await fetch(
      `https://api.spotify.com/v1/search?q=${encodedQuery}&type=track&limit=${limit}`,
      {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      }
    );

    if (!response.ok) {
      throw new Error(`Spotify search failed: ${response.statusText}`);
    }

    const data = await response.json() as { tracks: { items: SpotifyTrack[] } };

    console.log(`Spotify found ${data.tracks.items.length} results for "${query}"`);

    return data.tracks.items.map(mapTrack);
  } catch (error) {
    console.error('Spotify search error:', error);
    return [];
  }
}

export async function getSpotifyTrack(trackId: string): Promise<Song | null> {
  try {
    const token = await getAccessToken();
    const response = await fetch(`https://api.spotify.com/v1/tracks/${encodeURIComponent(trackId)}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });

    if (!response.ok) {
      console.log(`Spotify: Track lookup failed with status ${response.status}`);
      return null;
    }

    return mapTrack(await response.json() as SpotifyTrack);
  } catch (error) {
    console.error('Spotify track lookup error:', error);
    return null;
  }
}
