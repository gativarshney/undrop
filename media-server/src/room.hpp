#pragma once

#include "rtp_rewriter.hpp"

#include <rtc/rtc.hpp>

#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

// One browser in a call, as the media server sees it.
struct Peer {
	std::string id;
	std::shared_ptr<rtc::PeerConnection> connection;
	std::shared_ptr<rtc::Track> track; // one audio track, used in both directions
	RtpRewriter outgoing;              // numbering of the packets we send to this browser
	uint64_t packetsSent = 0;          // packets forwarded to this browser
};

// All state of one call lives here, in this one class. Nothing else in the
// media server remembers anything about a call. A later phase will copy this
// state to Redis so that another media server can take the call over.
//
// A Room is used from several threads: control messages from signaling
// change who is in it, while packets arrive on libdatachannel's threads.
// The mutex guards the peer list and each peer's rewriter and counter.
class Room {
public:
	static constexpr std::size_t kMaxPeers = 2;

	explicit Room(std::string id);

	const std::string &id() const { return mId; }

	// False if the room is full or the peer ID is already in use.
	bool add(std::shared_ptr<Peer> peer);

	// Takes the peer out and returns it, or returns null if it is not here.
	std::shared_ptr<Peer> remove(const std::string &peerId);

	std::shared_ptr<Peer> find(const std::string &peerId) const;
	std::vector<std::string> peerIds() const;
	std::vector<std::shared_ptr<Peer>> removeAll();
	bool empty() const;

	// Called for every RTP packet that arrives from `fromPeerId`.
	// Sends it on to the other person in the room, if there is one.
	void forward(const std::string &fromPeerId, rtc::binary packet);

private:
	const std::string mId;
	mutable std::mutex mMutex;
	std::vector<std::shared_ptr<Peer>> mPeers;
};
