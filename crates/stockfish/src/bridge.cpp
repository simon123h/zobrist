// The main function of Stockfish, with two pipes in place of the standard streams of a program.

#include <cerrno>
#include <csignal>
#include <iostream>
#include <memory>
#include <mutex>
#include <streambuf>
#include <unistd.h>

#include "attacks.h"
#include "misc.h"
#include "position.h"
#include "tune.h"
#include "uci.h"

namespace {

class Pipe: public std::streambuf {
   public:
    explicit Pipe(int descriptor) :
        descriptor_(descriptor) {
        setp(buffer_, buffer_ + sizeof buffer_);
    }
    ~Pipe() override {
        sync();
        close(descriptor_);
    }

   protected:
    int_type underflow() override {
        ssize_t count;
        do
            count = read(descriptor_, buffer_, sizeof buffer_);
        while (count < 0 && errno == EINTR);
        if (count <= 0)
            return traits_type::eof();
        setg(buffer_, buffer_, buffer_ + count);
        return traits_type::to_int_type(*gptr());
    }

    int_type overflow(int_type character) override {
        if (sync() != 0)
            return traits_type::eof();
        if (!traits_type::eq_int_type(character, traits_type::eof()))
            sputc(traits_type::to_char_type(character));
        return traits_type::not_eof(character);
    }

    int sync() override {
        const char* start = pbase();
        while (start < pptr())
        {
            const ssize_t count = write(descriptor_, start, static_cast<size_t>(pptr() - start));
            if (count < 0 && errno == EINTR)
                continue;
            if (count <= 0)
            {
                // Nobody reads any more. Drop the text, so that a search can still end.
                setp(buffer_, buffer_ + sizeof buffer_);
                return -1;
            }
            start += count;
        }
        setp(buffer_, buffer_ + sizeof buffer_);
        return 0;
    }

   private:
    const int descriptor_;
    char      buffer_[4096];
};

}  // namespace

// Runs one engine until it reads `quit` or the end of its input. Owns both descriptors. Two calls
// must not overlap, because Stockfish talks through the streams of the whole process.
extern "C" void zobrist_stockfish_run(int input, int output) {
    static std::once_flag prepared;
    std::call_once(prepared, [] {
        // A write to a closed pipe must fail instead of ending the app.
        std::signal(SIGPIPE, SIG_IGN);
        Stockfish::Attacks::init();
        Stockfish::Position::init();
    });

    Pipe  commands(input);
    Pipe  answers(output);
    auto* standardInput  = std::cin.rdbuf(&commands);
    auto* standardOutput = std::cout.rdbuf(&answers);
    // Reading a command would write out the answers, while a search thread adds to them. A line
    // then got lost or came twice. Stockfish itself writes out each answer under its lock.
    auto* tied = std::cin.tie(nullptr);
    {
        char  name[]      = "stockfish";
        char* arguments[] = {name, nullptr};
        auto  engine =
          std::make_unique<Stockfish::UCIEngine>(Stockfish::CommandLine(1, arguments));
        Stockfish::Tune::init(engine->engine_options());
        engine->loop();
    }
    std::cout.flush();
    std::cin.tie(tied);
    std::cin.rdbuf(standardInput);
    std::cout.rdbuf(standardOutput);
}
