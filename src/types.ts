export type MusicService = 'spotify' | 'youtube' | 'apple' | 'tidal' | 'all';

export interface Song {
  title: string;
  artist: string;
  album?: string;
  albumArt?: string;
  isrc?: string;
  spotifyUrl?: string;
  youtubeMusicUrl?: string;
  appleMusicUrl?: string;
  tidalUrl?: string;
  searchFallbacks?: MusicService[];
}
