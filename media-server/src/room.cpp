#include "room.hpp"

#include "log.hpp"

#include <algorithm>
#include <exception>
#include <utility>

Room::Room(std::string id) : mId(std::move(id)) {}

bool Room::add(std::shared_ptr<Peer> peer) {
	std::lock_guard<std::mutex> lock(mMutex);
	if (mPeers.size() >= kMaxPeers)
		return false;

	for (const auto &existing : mPeers) {
		if (existing->id == peer->id)
			return false;
	}

	mPeers.push_back(std::move(peer));
	return true;
}

std::shared_ptr<Peer> Room::remove(const std::string &peerId) {
	std::lock_guard<std::mutex> lock(mMutex);
	auto it = std::find_if(mPeers.begin(), mPeers.end(),
	                       [&](const auto &peer) { return peer->id == peerId; });
	if (it == mPeers.end())
		return nullptr;

	auto peer = *it;
	mPeers.erase(it);
	return peer;
}

std::shared_ptr<Peer> Room::find(const std::string &peerId) const {
	std::lock_guard<std::mutex> lock(mMutex);
	for (const auto &peer : mPeers) {
		if (peer->id == peerId)
			return peer;
	}
	return nullptr;
}

std::vector<std::string> Room::peerIds() const {
	std::lock_guard<std::mutex> lock(mMutex);
	std::vector<std::string> ids;
	for (const auto &peer : mPeers)
		ids.push_back(peer->id);
	return ids;
}

std::vector<std::shared_ptr<Peer>> Room::removeAll() {
	std::lock_guard<std::mutex> lock(mMutex);
	return std::exchange(mPeers, {});
}

bool Room::empty() const {
	std::lock_guard<std::mutex> lock(mMutex);
	return mPeers.empty();
}

void Room::forward(const std::string &fromPeerId, rtc::binary packet) {
	if (packet.size() < sizeof(rtc::RtpHeader))
		return;

	std::shared_ptr<rtc::Track> target;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		for (auto &peer : mPeers) {
			if (peer->id == fromPeerId)
				continue;

			// The other browser may still be connecting. Skipping the
			// packet here, before it is renumbered, means that browser
			// never sees a gap in the sequence numbers.
			if (!peer->track->isOpen())
				return;

			auto *header = reinterpret_cast<rtc::RtpHeader *>(packet.data());
			peer->outgoing.rewrite(*header);
			++peer->packetsSent;
			target = peer->track;
			break; // a room has at most one other person
		}
	}

	if (!target)
		return;

	// Sending happens outside the lock: it encrypts the packet and writes to
	// the socket, and nothing in the room needs protecting while it does.
	try {
		target->send(std::move(packet));
	} catch (const std::exception &e) {
		// The track can close between the check above and this call.
		logError("room=" + mId + " could not forward a packet: " + e.what());
	}
}
