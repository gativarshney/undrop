#pragma once

#include <rtc/rtp.hpp>

#include <cstdint>

// One RtpRewriter belongs to one outgoing stream: media server -> one browser.
//
// The browser was told, in the SDP offer, to expect exactly one audio stream
// with one SSRC. The packets we forward come from another browser, which
// picked its own SSRC and its own random starting sequence number and
// timestamp. And the sender can change: when a person leaves and someone new
// joins, a completely different numbering starts.
//
// So before a packet goes out, three header fields are rewritten:
//   SSRC            -> the SSRC this browser was told to expect
//   sequence number -> continues from the last packet we sent, with no jump
//   timestamp       -> continues from the last packet we sent
//
// Without this, a sender change can make the sequence number jump backwards.
// SRTP treats a backward jump as a replayed packet and refuses to send it.
class RtpRewriter {
public:
	// How far the timestamp moves forward when the sender changes: 960 ticks
	// is one 20 ms Opus packet at the 48000 Hz RTP clock.
	static constexpr uint32_t kSourceSwitchGap = 960;

	explicit RtpRewriter(uint32_t outSsrc = 0) : mOutSsrc(outSsrc) {}

	uint32_t outSsrc() const { return mOutSsrc; }

	void rewrite(rtc::RtpHeader &header) {
		const uint32_t sourceSsrc = header.ssrc();
		const uint16_t inSeq = header.seqNumber();
		const uint32_t inTimestamp = header.timestamp();

		const bool first = !mStarted;
		if (first) {
			mStarted = true;
			mSourceSsrc = sourceSsrc;
		} else if (sourceSsrc != mSourceSsrc) {
			// A new sender. Choose offsets so that its first packet lands
			// right after the last packet we sent.
			mSourceSsrc = sourceSsrc;
			mSeqOffset = static_cast<uint16_t>(mLastSeq + 1 - inSeq);
			mTimestampOffset = mLastTimestamp + kSourceSwitchGap - inTimestamp;
		}

		// Unsigned arithmetic wraps around, which is what RTP numbers do too.
		const uint16_t outSeq = static_cast<uint16_t>(inSeq + mSeqOffset);
		const uint32_t outTimestamp = inTimestamp + mTimestampOffset;

		// Remember the newest packet sent. A packet that arrives late (out
		// of order) must not move this mark backwards.
		if (first || static_cast<int16_t>(outSeq - mLastSeq) > 0) {
			mLastSeq = outSeq;
			mLastTimestamp = outTimestamp;
		}

		header.setSeqNumber(outSeq);
		header.setTimestamp(outTimestamp);
		header.setSsrc(mOutSsrc);
	}

private:
	uint32_t mOutSsrc;
	bool mStarted = false;
	uint32_t mSourceSsrc = 0;
	uint16_t mSeqOffset = 0;
	uint32_t mTimestampOffset = 0;
	uint16_t mLastSeq = 0;
	uint32_t mLastTimestamp = 0;
};
