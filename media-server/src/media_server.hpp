#pragma once

#include "config.hpp"
#include "room.hpp"

#include <nlohmann/json.hpp>

#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>

// Owns the rooms and reacts to control messages from signaling.
//
// The media server never decides by itself who is in a call. It is told
// "join" and "leave" over the control link and does exactly that. The message
// formats are described in docs/PROTOCOL.md.
class MediaServer {
public:
	// How replies and events get back to signaling.
	using Send = std::function<void(const nlohmann::json &)>;

	MediaServer(Config config, Send send);

	// Entry point for every control message.
	void handle(const nlohmann::json &message);

	// Drops every call. Used when the control link is lost, because then
	// nobody is left who could tell us about leaves.
	void clear();

private:
	void join(const std::string &roomId, const std::string &peerId);
	void answer(const std::string &roomId, const std::string &peerId, const std::string &sdp);
	void candidate(const std::string &roomId, const std::string &peerId,
	               const std::string &candidate, const std::string &mid);
	void leave(const std::string &roomId, const std::string &peerId);

	std::shared_ptr<Peer> createPeer(const std::shared_ptr<Room> &room, const std::string &peerId);
	std::shared_ptr<Peer> findPeer(const std::string &roomId, const std::string &peerId);
	void sendError(const std::string &roomId, const std::string &peerId, const std::string &text);

	const Config mConfig;
	const Send mSend;

	std::mutex mMutex; // guards mRooms, never held while a packet is forwarded
	std::map<std::string, std::shared_ptr<Room>> mRooms;
};
