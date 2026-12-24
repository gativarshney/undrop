#include "media_server.hpp"

#include "log.hpp"

#include <cstdlib>
#include <exception>
#include <random>
#include <utility>
#include <vector>

using nlohmann::json;

namespace {

// The "m=" section name of our single audio track. ICE candidates refer to it.
const char *const kAudioMid = "audio";

// Opus is always offered as payload type 111. Both browsers answer with the
// number they were offered, so packets can be forwarded without touching it.
const int kOpusPayloadType = 111;

// What we ask the browser's Opus encoder for: packets of at least 10 ms, and
// in-band error correction. Stereo and a high bitrate are deliberately not
// requested, so the browser sends mono speech at its normal voice bitrate.
const char *const kOpusSettings = "minptime=10;useinbandfec=1";

uint32_t randomSsrc() {
	std::random_device device;
	std::uniform_int_distribution<uint32_t> any(1, 0xFFFFFFFF);
	return any(device);
}

std::string stateName(rtc::PeerConnection::State state) {
	using State = rtc::PeerConnection::State;
	switch (state) {
	case State::New:
		return "new";
	case State::Connecting:
		return "connecting";
	case State::Connected:
		return "connected";
	case State::Disconnected:
		return "disconnected";
	case State::Failed:
		return "failed";
	case State::Closed:
		return "closed";
	}
	return "unknown";
}

// Which addresses the audio actually travelled between, as ICE chose them.
std::string describePath(rtc::PeerConnection &connection) {
	rtc::Candidate local;
	rtc::Candidate remote;
	if (!connection.getSelectedCandidatePair(&local, &remote))
		return "no network path was chosen";

	auto show = [](const rtc::Candidate &candidate) {
		return candidate.address().value_or("?") + ":" + std::to_string(candidate.port().value_or(0));
	};
	return "path was local " + show(local) + " to remote " + show(remote);
}

} // namespace

MediaServer::MediaServer(Config config, Send send)
    : mConfig(std::move(config)), mSend(std::move(send)) {}

void MediaServer::handle(const json &message) {
	std::string roomId;
	std::string peerId;
	try {
		const std::string type = message.at("type").get<std::string>();

		if (type == "crash") {
			crash();
			return;
		}

		roomId = message.at("room").get<std::string>();
		peerId = message.at("peer").get<std::string>();

		if (type == "join") {
			join(roomId, peerId);
		} else if (type == "answer") {
			answer(roomId, peerId, message.at("sdp").get<std::string>());
		} else if (type == "candidate") {
			candidate(roomId, peerId, message.at("candidate").get<std::string>(),
			          message.value("mid", std::string(kAudioMid)));
		} else if (type == "leave") {
			leave(roomId, peerId);
		} else {
			sendError(roomId, peerId, "unknown message type \"" + type + "\"");
		}
	} catch (const std::exception &e) {
		// A missing field, a wrong type, or an SDP the library refuses.
		sendError(roomId, peerId, e.what());
	}
}

void MediaServer::join(const std::string &roomId, const std::string &peerId) {
	std::shared_ptr<Peer> peer;
	bool added = false;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		auto it = mRooms.find(roomId);
		auto room = it != mRooms.end() ? it->second : std::make_shared<Room>(roomId);

		// The connection is created before the peer enters the room, so a
		// packet from the other person can never meet a half-built peer.
		// Creating it runs no callbacks, so holding the lock here is safe.
		// If it throws, nothing has been changed yet.
		peer = createPeer(room, peerId);
		added = room->add(peer);
		if (added)
			mRooms[roomId] = room; // a new room enters the map only with a peer in it
	}

	if (!added) {
		peer->connection->close();
		sendError(roomId, peerId, "room is full or the peer ID is already in it");
		return;
	}

	logInfo("room=" + roomId + " peer=" + peerId + " joined");

	// Starts ICE gathering and produces the SDP offer. The offer and the
	// candidates leave through the callbacks set in createPeer().
	peer->connection->setLocalDescription();
}

std::shared_ptr<Peer> MediaServer::createPeer(const std::shared_ptr<Room> &room,
                                              const std::string &peerId) {
	rtc::Configuration rtcConfig;
	// One fixed UDP port for every call. "Mux" lets all connections share it:
	// incoming packets are sorted by the ICE username they carry.
	rtcConfig.portRangeBegin = mConfig.mediaPort;
	rtcConfig.portRangeEnd = mConfig.mediaPort;
	rtcConfig.enableIceUdpMux = true;
	// No iceServers: no STUN and no TURN. Everything is local in Phase 1.

	auto peer = std::make_shared<Peer>();
	peer->id = peerId;
	peer->outgoing = RtpRewriter(randomSsrc());
	peer->connection = std::make_shared<rtc::PeerConnection>(rtcConfig);

	// The callbacks below run later, on libdatachannel's threads. They copy
	// what they need (strings and the send function) and never hold a pointer
	// to the Peer, so a peer that has left cannot be touched by mistake.
	const std::string roomId = room->id();
	const Send send = mSend;
	const std::string port = std::to_string(mConfig.mediaPort);
	const std::vector<std::string> advertisedIps = mConfig.advertisedIps;

	peer->connection->onLocalDescription(
	    [send, roomId, peerId, port, advertisedIps](rtc::Description description) {
		    send({{"type", "offer"},
		          {"room", roomId},
		          {"peer", peerId},
		          {"sdp", std::string(description)}});

		    // The candidates the library finds by itself carry the container's
		    // own IP address. A browser outside Docker cannot reach that, so
		    // we also advertise the same UDP port at each configured address
		    // (by default 127.0.0.1, where Docker publishes the port).
		    for (const std::string &ip : advertisedIps) {
			    send({{"type", "candidate"},
			          {"room", roomId},
			          {"peer", peerId},
			          {"candidate", "candidate:9 1 UDP 2130706431 " + ip + " " + port + " typ host"},
			          {"mid", kAudioMid}});
		    }
	    });

	peer->connection->onLocalCandidate([send, roomId, peerId](rtc::Candidate candidate) {
		send({{"type", "candidate"},
		      {"room", roomId},
		      {"peer", peerId},
		      {"candidate", candidate.candidate()},
		      {"mid", candidate.mid()}});
	});

	peer->connection->onStateChange([send, roomId, peerId](rtc::PeerConnection::State state) {
		const std::string name = stateName(state);
		logInfo("room=" + roomId + " peer=" + peerId + " connection " + name);
		send({{"type", "state"}, {"room", roomId}, {"peer", peerId}, {"state", name}});
	});

	// One audio track that both receives this browser's microphone and sends
	// it the other person's audio. The SSRC written here is the one the
	// browser will expect on every packet we forward to it.
	rtc::Description::Audio audio(kAudioMid, rtc::Description::Direction::SendRecv);
	audio.addOpusCodec(kOpusPayloadType, std::string(kOpusSettings));
	audio.addSSRC(peer->outgoing.outSsrc(), "undrop", "undrop", "audio");
	peer->track = peer->connection->addTrack(audio);

	// Answers the browser's RTCP sender reports with receiver reports, and
	// hands only RTP packets on to onMessage below.
	peer->track->setMediaHandler(std::make_shared<rtc::RtcpReceivingSession>());

	// The room is held weakly: a packet that is still in flight when the
	// room has been deleted is dropped.
	std::weak_ptr<Room> weakRoom = room;
	peer->track->onMessage(
	    [weakRoom, peerId](rtc::binary packet) {
		    if (auto room = weakRoom.lock())
			    room->forward(peerId, std::move(packet));
	    },
	    nullptr);

	return peer;
}

void MediaServer::answer(const std::string &roomId, const std::string &peerId,
                         const std::string &sdp) {
	auto peer = findPeer(roomId, peerId);
	if (!peer) {
		sendError(roomId, peerId, "answer for a peer that is not in the room");
		return;
	}
	peer->connection->setRemoteDescription(rtc::Description(sdp, "answer"));
}

void MediaServer::candidate(const std::string &roomId, const std::string &peerId,
                            const std::string &candidate, const std::string &mid) {
	auto peer = findPeer(roomId, peerId);
	if (!peer)
		return; // a late candidate for someone who already left, not an error

	logInfo("room=" + roomId + " peer=" + peerId + " remote candidate: " + candidate);
	peer->connection->addRemoteCandidate(rtc::Candidate(candidate, mid));
}

void MediaServer::leave(const std::string &roomId, const std::string &peerId) {
	std::shared_ptr<Peer> peer;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		auto it = mRooms.find(roomId);
		if (it == mRooms.end())
			return;

		peer = it->second->remove(peerId);
		if (it->second->empty())
			mRooms.erase(it);
	}

	if (!peer)
		return;

	logInfo("room=" + roomId + " peer=" + peerId + " left, " +
	        std::to_string(peer->packetsSent) + " packets were forwarded to it, " +
	        describePath(*peer->connection));

	// Closed outside the lock, on this control thread. The Peer and its
	// connection are destroyed when `peer` goes out of scope here, never
	// inside one of the connection's own callbacks.
	peer->connection->close();
}

// Ends the process the way a crash does: at once, with no goodbye to anyone
// and no cleanup. The operating system closes the sockets. Used to show what
// happens to calls when a media server dies.
void MediaServer::crash() {
	if (!mConfig.allowCrash) {
		logError("ignored a crash request: ALLOW_CRASH is not set");
		return;
	}
	logError("crashing on request");
	std::_Exit(EXIT_FAILURE);
}

json MediaServer::hello() {
	json peers = json::array();
	{
		std::lock_guard<std::mutex> lock(mMutex);
		for (const auto &entry : mRooms) {
			for (const std::string &peerId : entry.second->peerIds())
				peers.push_back({{"room", entry.first}, {"peer", peerId}});
		}
	}
	return {{"type", "hello"}, {"node", mConfig.nodeId}, {"peers", peers}};
}

std::size_t MediaServer::clear() {
	std::vector<std::shared_ptr<Peer>> peers;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		for (auto &entry : mRooms) {
			auto removed = entry.second->removeAll();
			peers.insert(peers.end(), removed.begin(), removed.end());
		}
		mRooms.clear();
	}

	if (!peers.empty())
		logInfo("dropping " + std::to_string(peers.size()) + " peer(s)");

	for (auto &peer : peers)
		peer->connection->close();
	return peers.size();
}

std::shared_ptr<Peer> MediaServer::findPeer(const std::string &roomId, const std::string &peerId) {
	std::lock_guard<std::mutex> lock(mMutex);
	auto it = mRooms.find(roomId);
	if (it == mRooms.end())
		return nullptr;
	return it->second->find(peerId);
}

void MediaServer::sendError(const std::string &roomId, const std::string &peerId,
                            const std::string &text) {
	logError("room=" + roomId + " peer=" + peerId + " " + text);
	mSend({{"type", "error"}, {"room", roomId}, {"peer", peerId}, {"message", text}});
}
