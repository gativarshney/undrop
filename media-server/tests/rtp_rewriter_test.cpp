// Unit test for RtpRewriter. It runs during the Docker build, so the image
// is not produced if the rewriter is wrong.

#include "../src/rtp_rewriter.hpp"

#include <cstdlib>
#include <iostream>

namespace {

int failures = 0;

void expectEqual(const char *what, uint32_t actual, uint32_t expected) {
	if (actual == expected)
		return;
	std::cerr << "FAIL " << what << ": got " << actual << ", expected " << expected << std::endl;
	++failures;
}

rtc::RtpHeader packet(uint32_t ssrc, uint16_t seq, uint32_t timestamp) {
	rtc::RtpHeader header{};
	header.preparePacket();
	header.setSsrc(ssrc);
	header.setSeqNumber(seq);
	header.setTimestamp(timestamp);
	return header;
}

void firstPacketKeepsItsNumbers() {
	RtpRewriter rewriter(1111);
	auto p = packet(42, 5000, 90000);
	rewriter.rewrite(p);
	expectEqual("first ssrc", p.ssrc(), 1111);
	expectEqual("first seq", p.seqNumber(), 5000);
	expectEqual("first timestamp", p.timestamp(), 90000);
}

void sameSenderStaysInStep() {
	RtpRewriter rewriter(1111);
	auto a = packet(42, 65535, 1000);
	auto b = packet(42, 0, 1960); // the sender's sequence number wrapped
	rewriter.rewrite(a);
	rewriter.rewrite(b);
	expectEqual("wrap seq a", a.seqNumber(), 65535);
	expectEqual("wrap seq b", b.seqNumber(), 0);
	expectEqual("wrap timestamp b", b.timestamp(), 1960);
}

void newSenderContinuesWithoutJump() {
	RtpRewriter rewriter(1111);
	auto a1 = packet(42, 5000, 90000);
	auto a2 = packet(42, 5001, 90960);
	rewriter.rewrite(a1);
	rewriter.rewrite(a2);

	// A different sender whose numbers are far lower.
	auto b1 = packet(77, 100, 500);
	auto b2 = packet(77, 101, 1460);
	rewriter.rewrite(b1);
	rewriter.rewrite(b2);
	expectEqual("switch ssrc", b1.ssrc(), 1111);
	expectEqual("switch seq 1", b1.seqNumber(), 5002);
	expectEqual("switch seq 2", b2.seqNumber(), 5003);
	expectEqual("switch timestamp 1", b1.timestamp(), 90960 + RtpRewriter::kSourceSwitchGap);
	expectEqual("switch timestamp 2", b2.timestamp(), 90960 + RtpRewriter::kSourceSwitchGap + 960);
}

void latePacketDoesNotMoveTheMarkBack() {
	RtpRewriter rewriter(1111);
	auto a1 = packet(42, 10, 1000);
	auto a3 = packet(42, 12, 2920);
	auto a2 = packet(42, 11, 1960); // arrives after a3
	rewriter.rewrite(a1);
	rewriter.rewrite(a3);
	rewriter.rewrite(a2);
	expectEqual("late seq", a2.seqNumber(), 11);

	// The next sender must continue after 12, not after the late 11.
	auto b1 = packet(77, 30000, 7);
	rewriter.rewrite(b1);
	expectEqual("after late seq", b1.seqNumber(), 13);
	expectEqual("after late timestamp", b1.timestamp(), 2920 + RtpRewriter::kSourceSwitchGap);
}

} // namespace

int main() {
	firstPacketKeepsItsNumbers();
	sameSenderStaysInStep();
	newSenderContinuesWithoutJump();
	latePacketDoesNotMoveTheMarkBack();

	if (failures > 0) {
		std::cerr << failures << " check(s) failed" << std::endl;
		return EXIT_FAILURE;
	}
	std::cout << "rtp_rewriter_test: all checks passed" << std::endl;
	return EXIT_SUCCESS;
}
