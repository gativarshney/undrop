#pragma once

#include "config.hpp"
#include "room.hpp"

#include <nlohmann/json.hpp>

#include <cstddef>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>

// Owns the rooms and reacts to control messages from the coordinator.
//
// The media server never decides by itself who is in a call. It is told
// "join" and "leave" over the control link and does exactly that. The message
// formats are described in docs/PROTOCOL.md.
class MediaServer {
public:
	// How replies and events get back to the coordinator.
	using Send = std::function<void(const nlohmann::json &)>;

	MediaServer(Config config, Send send);

	// Entry point for every control message.
	void handle(const nlohmann::json &message);

	// The first message for a coordinator that has just connected: who we
	// are and every peer we hold. After a restart of the coordinator this is
	// how it finds out which calls are still running here.
	nlohmann::json hello();

	// Drops every call. Used when this server stops, and when there has been
	// no coordinator for too long. Returns how many peers were dropped.
	std::size_t clear();

private:
	void join(const std::string &roomId, const std::string &peerId);
	void answer(const std::string &roomId, const std::string &peerId, const std::string &sdp);
	void candidate(const std::string &roomId, const std::string &peerId,
	               const std::string &candidate, const std::string &mid);
	void leave(const std::string &roomId, const std::string &peerId);
	void crash();

	std::shared_ptr<Peer> createPeer(const std::shared_ptr<Room> &room, const std::string &peerId);
	std::shared_ptr<Peer> findPeer(const std::string &roomId, const std::string &peerId);
	void sendError(const std::string &roomId, const std::string &peerId, const std::string &text);

	const Config mConfig;
	const Send mSend;

	std::mutex mMutex; // guards mRooms, never held while a packet is forwarded
	std::map<std::string, std::shared_ptr<Room>> mRooms;
};
