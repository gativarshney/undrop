// Reads the few numbers the page shows from the browser's own statistics.

export interface AudioStats {
  packetsSent: number | null;
  packetsReceived: number | null;
  packetsLost: number | null;
  jitterMs: number | null;
}

export async function readAudioStats(connection: RTCPeerConnection): Promise<AudioStats> {
  const stats: AudioStats = {
    packetsSent: null,
    packetsReceived: null,
    packetsLost: null,
    jitterMs: null,
  };

  // getStats() returns many records. Two matter here: what we send
  // ("outbound-rtp") and what we receive ("inbound-rtp"), for audio.
  const report = await connection.getStats();
  report.forEach((record) => {
    if (record.kind !== "audio") return;

    if (record.type === "outbound-rtp") {
      stats.packetsSent = record.packetsSent ?? null;
    } else if (record.type === "inbound-rtp") {
      stats.packetsReceived = record.packetsReceived ?? null;
      stats.packetsLost = record.packetsLost ?? null;
      // The browser reports jitter in seconds.
      stats.jitterMs = typeof record.jitter === "number" ? record.jitter * 1000 : null;
    }
  });

  return stats;
}
