#!/bin/sh
# A protocol fixture. Its answers depend only on the position and requested line count.
printf '%s\n' "$$" > "$0.pid"
lines=1
position=
while IFS= read -r command; do
    printf '%s\n' "$command" >> "$0.commands"
    printf '%s\n' "$command" >> "$0.$$.commands"
    case "$command" in
        uci)
            if [ "${0##*/}" != single-line ]; then echo 'id name Engine A'; fi
            echo 'id author A Team'
            case "${0##*/}" in
                single-line) ;;
                two-lines) echo 'option name MultiPV type spin default 1 min 1 max 2' ;;
                *) echo 'option name MultiPV type spin default 1 min 1 max 5' ;;
            esac
            echo uciok ;;
        'setoption name MultiPV value '*) lines=${command##* } ;;
        isready) echo readyok ;;
        position\ *) position=$command ;;
        'go infinite')
            # The window test can hold the next answer until it has seen the old rows clear.
            while [ -e "$0.hold" ]; do sleep 0.02; done
            case "$position" in
                'position startpos')
                    if [ "$lines" -ge 2 ]; then
                        echo 'info depth 30 multipv 1 score cp 34 wdl 84 911 5 nodes 25310000 nps 7555000 pv e2e4 e7e5'
                        if [ "${0##*/}" = variation ]; then
                            echo 'info multipv 2 score cp 12 pv e2e4 c7c5 g1f3'
                            if [ -e "$0.rerank" ]; then
                                while [ -e "$0.rerank" ]; do sleep 0.02; done
                                echo 'info depth 9 multipv 2 score cp 15 pv d2d4 d7d5'
                            fi
                        else
                            echo 'info multipv 2 score cp 12 pv d2d4 d7d5'
                        fi
                        if [ "$lines" -ge 3 ]; then echo 'info multipv 3 score cp 10 pv g1f3'; fi
                        if [ "$lines" -ge 4 ]; then echo 'info multipv 4 score cp 8 pv c2c4'; fi
                        if [ "$lines" -ge 5 ]; then echo 'info multipv 5 score cp 6 pv g2g3'; fi
                    else
                        echo 'info depth 8 score cp 34 pv e2e4 e7e5'
                    fi ;;
                'position startpos moves e2e4')
                    echo 'info depth 8 score cp 27 pv c7c5 g1f3' ;;
                # What White threatens after 1. e4, with Black passing.
                'position fen rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1')
                    echo 'info depth 8 score cp 90 pv d2d4' ;;
                'position startpos moves e2e4 e7e5')
                    echo 'info depth 8 score cp 30 pv g1f3 b8c6' ;;
                'position fen 8/8/8/8/8/5kq1/8/7K b - - 0 1')
                    echo 'info depth 8 score mate 1 pv g3g2' ;;
                'position fen 8/8/8/8/8/5kq1/8/7K b - - 0 1 moves g3g2')
                    # Stockfish says this about a mated side, then ends the search.
                    echo 'info depth 0 score mate 0'
                    echo 'bestmove (none)' ;;
            esac ;;
        stop)
            # Engines may finish reporting on the previous position after a stop.
            echo 'info depth 31 nps 9000000 score cp 99 pv c7c5'
            echo 'bestmove (none)' ;;
        quit) exit 0 ;;
    esac
done
