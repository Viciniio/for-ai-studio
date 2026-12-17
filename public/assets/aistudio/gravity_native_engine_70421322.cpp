#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <iterator>
#include <iostream>
#include <limits>
#include <sstream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace g5 {
using U64 = std::uint64_t;
constexpr int W = 9, H = 7, CELLS = W * H, WIN = 5;
constexpr int NWIN = 92, NPAT = 256, TSIZE = 8, TABLE = 65536;
constexpr double MATE = 10000.0;
constexpr int EXACT = 0, LOWER = 1, UPPER = 2;
constexpr int MAX_PLY = CELLS + 4;

struct State {
    U64 x = 0, o = 0;
    std::array<int, W> h{};
    int side = 1; // 1 = X, 2 = O
    int ply = 0;
    int winner = 0;
    U64 hash = 0;
};

struct TTEntry {
    U64 x = 0, o = 0;
    int side = 0, extension = 0, depth = -1, flag = EXACT, move = -1;
    double score = 0.0;
};

struct Candidate {
    double order = 0.0;
    int col = -1;
    State after;
};

std::array<std::array<int, WIN>, NWIN> windows{};
std::array<U64, NWIN> win_masks{};
std::array<std::vector<int>, CELLS> cell_windows{};
std::array<std::array<int, TSIZE>, NPAT> patterns{};
std::array<char, 32> pattern_signature{};
std::vector<float> weights;
std::array<std::uint16_t, TABLE> swap_code{};
U64 zobrist[2][CELLS]{};
U64 zobrist_side = 0;
std::uint32_t trained_games = 0, training_steps = 0;

U64 splitmix64(U64 &x) {
    U64 z = (x += 0x9e3779b97f4a7c15ULL);
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}

int cell(int c, int r) { return c * H + r; }
int other(int side) { return side == 1 ? 2 : 1; }
U64 bit_at(int c, int r) { return U64(1) << cell(c, r); }

void init_zobrist() {
    U64 seed = 0xC05F1A7E9B31ULL;
    for (int s = 0; s < 2; ++s)
        for (int p = 0; p < CELLS; ++p)
            zobrist[s][p] = splitmix64(seed);
    zobrist_side = splitmix64(seed);
}

void init_windows() {
    int n = 0;
    // Horizontal: 7 rows x 5 starts = 35.
    for (int c = 0; c <= W - WIN; ++c) {
        for (int r = 0; r < H; ++r) {
            U64 mask = 0;
            for (int k = 0; k < WIN; ++k) {
                int p = cell(c + k, r);
                windows[n][k] = p;
                mask |= U64(1) << p;
            }
            win_masks[n++] = mask;
        }
    }
    // Vertical: 9 columns x 3 starts = 27.
    for (int c = 0; c < W; ++c) {
        for (int r = 0; r <= H - WIN; ++r) {
            U64 mask = 0;
            for (int k = 0; k < WIN; ++k) {
                int p = cell(c, r + k);
                windows[n][k] = p;
                mask |= U64(1) << p;
            }
            win_masks[n++] = mask;
        }
    }
    // Two diagonals, 15 each.
    for (int dir = 0; dir < 2; ++dir) {
        int dr = dir == 0 ? 1 : -1;
        for (int c = 0; c <= W - WIN; ++c) {
            for (int r = 0; r < H; ++r) {
                int end_r = r + dr * (WIN - 1);
                if (end_r < 0 || end_r >= H) continue;
                U64 mask = 0;
                for (int k = 0; k < WIN; ++k) {
                    int p = cell(c + k, r + dr * k);
                    windows[n][k] = p;
                    mask |= U64(1) << p;
                }
                win_masks[n++] = mask;
            }
        }
    }
    if (n != NWIN) throw std::runtime_error("win-window count mismatch");
    for (int wi = 0; wi < NWIN; ++wi) {
        for (int k = 0; k < WIN; ++k)
            cell_windows[windows[wi][k]].push_back(wi);
    }
}

bool load_patterns(const std::string &path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    for (int i = 0; i < NPAT; ++i) {
        for (int k = 0; k < TSIZE; ++k) {
            unsigned char v = 0;
            in.read(reinterpret_cast<char *>(&v), 1);
            if (!in || v >= CELLS) return false;
            patterns[i][k] = static_cast<int>(v);
        }
    }
    char extra;
    if (in.read(&extra, 1)) return false;
    std::ifstream sig(path + ".sig", std::ios::binary);
    if (!sig) return false;
    sig.read(pattern_signature.data(), static_cast<std::streamsize>(pattern_signature.size()));
    if (!sig) return false;
    if (sig.read(&extra, 1)) return false;
    return true;
}

bool load_model(const std::string &path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    char magic[8]{};
    std::uint32_t w = 0, h = 0, np = 0, ts = 0;
    char signature[32]{};
    in.read(magic, 8);
    in.read(reinterpret_cast<char *>(&w), 4);
    in.read(reinterpret_cast<char *>(&h), 4);
    in.read(reinterpret_cast<char *>(&np), 4);
    in.read(reinterpret_cast<char *>(&ts), 4);
    in.read(signature, 32);
    if (!in || std::string(magic, 8) != "G5NTUP02" ||
        w != W || h != H || np != NPAT || ts != TSIZE ||
        !std::equal(std::begin(signature), std::end(signature), pattern_signature.begin())) return false;
    in.read(reinterpret_cast<char *>(&trained_games), 4);
    in.read(reinterpret_cast<char *>(&training_steps), 4);
    if (!in) return false;
    weights.resize(static_cast<std::size_t>(NPAT) * TABLE);
    in.read(reinterpret_cast<char *>(weights.data()),
            static_cast<std::streamsize>(weights.size() * sizeof(float)));
    if (!in) return false;
    char extra;
    if (in.read(&extra, 1)) return false;
    return true;
}

void init_swap_code() {
    for (int code = 0; code < TABLE; ++code) {
        int swapped = 0;
        for (int k = 0; k < TSIZE; ++k) {
            int v = (code >> (2 * k)) & 3;
            if (v == 1) v = 2;
            else if (v == 2) v = 1;
            swapped |= v << (2 * k);
        }
        swap_code[code] = static_cast<std::uint16_t>(swapped);
    }
}

bool winning_drop(U64 stones, int c, int r) {
    int p = cell(c, r);
    U64 b = U64(1) << p;
    for (int wi : cell_windows[p]) {
        U64 needed = win_masks[wi] ^ b;
        if ((stones & needed) == needed) return true;
    }
    return false;
}

std::vector<int> winning_columns(const State &s, int player) {
    U64 stones = player == 1 ? s.x : s.o;
    std::vector<int> wins;
    wins.reserve(4);
    for (int c = 0; c < W; ++c) {
        int r = s.h[c];
        if (r < H && winning_drop(stones, c, r)) wins.push_back(c);
    }
    return wins;
}

std::vector<int> legal_columns(const State &s) {
    std::vector<int> legal;
    legal.reserve(W);
    for (int c = 0; c < W; ++c) if (s.h[c] < H) legal.push_back(c);
    return legal;
}

State apply_move(const State &s, int col) {
    if (col < 0 || col >= W || s.h[col] >= H)
        throw std::runtime_error("illegal column");
    State a = s;
    int row = a.h[col];
    int p = cell(col, row);
    U64 b = U64(1) << p;
    int mover = s.side;
    if (mover == 1) a.x |= b;
    else a.o |= b;
    a.h[col]++;
    a.ply++;
    a.side = other(mover);
    a.hash ^= zobrist[mover - 1][p] ^ zobrist_side;
    U64 stones = mover == 1 ? a.x : a.o;
    if (winning_drop(stones, col, row)) a.winner = mover;
    return a;
}

inline double line_value(int count, int own_drops, int missing, int direct_targets) {
    static constexpr double base[6] = {0.0, 1.2, 5.0, 23.0, 125.0, 0.0};
    int support_debt = std::max(0, own_drops - missing);
    int tempo_cost = std::max(0, own_drops - 1);
    double value = base[count] / (1.0 + 0.42 * support_debt + 0.16 * tempo_cost);
    if (count == 4) value += direct_targets ? 210.0 : 48.0 / (1.0 + support_debt);
    else if (count == 3 && direct_targets >= 2) value += 12.0;
    else if (count == 2 && direct_targets >= 2) value += 2.5;
    return value;
}

double strategic_heuristic(const State &s, int perspective) {
    U64 own = perspective == 1 ? s.x : s.o;
    U64 opp = perspective == 1 ? s.o : s.x;
    double raw = 0.0;
    std::array<bool, W> own_targets{}, opp_targets{};
    int own_plans = 0, opp_plans = 0;
    for (int wi = 0; wi < NWIN; ++wi) {
        int own_count = 0, opp_count = 0;
        std::array<int, W> max_missing;
        std::array<int, W> direct_count{};
        max_missing.fill(-1);
        for (int k = 0; k < WIN; ++k) {
            int p = windows[wi][k];
            U64 b = U64(1) << p;
            if (own & b) ++own_count;
            else if (opp & b) ++opp_count;
            else {
                int c = p / H, r = p % H;
                max_missing[c] = std::max(max_missing[c], r);
                if (r == s.h[c]) ++direct_count[c];
            }
        }
        if ((own_count && opp_count) || (!own_count && !opp_count)) continue;
        int count = own_count ? own_count : opp_count;
        int drops = 0, direct = 0;
        for (int c = 0; c < W; ++c) if (max_missing[c] >= 0) {
            drops += std::max(0, max_missing[c] - s.h[c] + 1);
            direct += direct_count[c];
        }
        int missing = WIN - count;
        double value = line_value(count, drops, missing, direct);
        if (own_count) {
            raw += value;
            if (own_count >= 2) ++own_plans;
            if (own_count == 4 && direct) {
                for (int c = 0; c < W; ++c) if (direct_count[c]) own_targets[c] = true;
            }
        } else {
            raw -= 1.12 * value;
            if (opp_count >= 2) ++opp_plans;
            if (opp_count == 4 && direct) {
                for (int c = 0; c < W; ++c) if (direct_count[c]) opp_targets[c] = true;
            }
        }
    }
    double center = 0.0;
    for (int c = 0; c < W; ++c) {
        int height = s.h[c];
        if (!height) continue;
        double weight = 1.0 - std::abs(c - 4) / 8.0;
        int own_n = 0;
        for (int r = 0; r < height; ++r)
            if (own & bit_at(c, r)) ++own_n;
        center += weight * (own_n - (height - own_n)) * 0.35;
    }
    raw += center;
    int own_target_count = 0, opp_target_count = 0;
    for (int c = 0; c < W; ++c) {
        own_target_count += own_targets[c] ? 1 : 0;
        opp_target_count += opp_targets[c] ? 1 : 0;
    }
    raw += 2.0 * std::max(0, own_target_count - 1);
    raw -= 2.5 * std::max(0, opp_target_count - 1);
    raw += 0.05 * std::min(own_plans, 12) - 0.06 * std::min(opp_plans, 12);
    return std::tanh(raw / 420.0);
}

inline int symbol(U64 own, U64 opp, const State &s, int p) {
    U64 b = U64(1) << p;
    if (own & b) return 1;
    if (opp & b) return 2;
    int c = p / H, r = p % H;
    return r == s.h[c] ? 3 : 0;
}

std::pair<double, double> model_values(const State &s) {
    U64 own = s.side == 1 ? s.x : s.o;
    U64 opp = s.side == 1 ? s.o : s.x;
    double sum_own = 0.0, sum_opp = 0.0;
    for (int pi = 0; pi < NPAT; ++pi) {
        int code = 0, mirror_code = 0;
        for (int k = 0; k < TSIZE; ++k) {
            int p = patterns[pi][k];
            int c = p / H, r = p % H;
            int mp = (W - 1 - c) * H + r;
            code |= symbol(own, opp, s, p) << (2 * k);
            mirror_code |= symbol(own, opp, s, mp) << (2 * k);
        }
        std::size_t off = static_cast<std::size_t>(pi) * TABLE;
        int swapped = swap_code[code];
        int mirror_swapped = swap_code[mirror_code];
        sum_own += weights[off + code] + weights[off + mirror_code];
        sum_opp += weights[off + swapped] + weights[off + mirror_swapped];
    }
    return {std::tanh(sum_own), std::tanh(sum_opp)};
}

double evaluate_side(const State &s) {
    if (s.ply >= CELLS) return 0.0;
    auto mv = model_values(s);
    double learned = 0.5 * (mv.first - mv.second);
    int side = s.side, opp = other(side);
    double prior = 0.5 * (strategic_heuristic(s, side) - strategic_heuristic(s, opp));
    double learned_share = trained_games < 5000 ? 0.25 : 0.45;
    double v = learned_share * learned + (1.0 - learned_share) * prior;
    return std::max(-0.97, std::min(0.97, v));
}

class Search {
public:
    Search(double seconds) : started_(Clock::now()), deadline_(started_ + std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(seconds))) {
        tt_.reserve(300000);
        eval_cache_.reserve(100000);
    }

    struct Result { int move = 4, depth = 0; double score = 0; std::uint64_t nodes = 0, qnodes = 0; double ms = 0; std::size_t tt = 0; };

    Result run(const State &root) {
        Result out;
        auto legal = legal_columns(root);
        if (legal.empty()) throw std::runtime_error("no legal move");
        auto wins = winning_columns(root, root.side);
        if (!wins.empty()) {
            out.move = *std::min_element(wins.begin(), wins.end(), [](int a, int b) {
                if (std::abs(a - 4) != std::abs(b - 4)) return std::abs(a - 4) < std::abs(b - 4);
                return a < b;
            });
            out.score = 1.0; out.depth = 0; out.nodes = 1; finish(out); return out;
        }
        auto opp_wins = winning_columns(root, other(root.side));
        if (opp_wins.size() == 1) {
            out.move = opp_wins.front(); out.score = 0.92; out.depth = 0; out.nodes = 1;
            finish(out); return out;
        }

        int fallback = legal.front();
        double fallback_score = -std::numeric_limits<double>::infinity();
        for (int col : legal) {
            State a = apply_move(root, col);
            double v = strategic_heuristic(a, root.side);
            if (v > fallback_score || (v == fallback_score && std::abs(col - 4) < std::abs(fallback - 4))) {
                fallback_score = v; fallback = col;
            }
        }
        out.move = fallback;
        double best_score = -std::numeric_limits<double>::infinity();
        int best_move = fallback;

        for (int depth = 1; depth <= 20; ++depth) {
            try {
                double alpha = -std::numeric_limits<double>::infinity();
                const double beta = std::numeric_limits<double>::infinity();
                double iteration_best = -std::numeric_limits<double>::infinity();
                int iteration_move = best_move;
                auto root_moves = legal;
                std::sort(root_moves.begin(), root_moves.end(), [&](int a, int b) {
                    State sa = apply_move(root, a), sb = apply_move(root, b);
                    double va = strategic_heuristic(sa, root.side) + (a == best_move ? 0.5 : 0.0) - 0.003 * std::abs(a - 4);
                    double vb = strategic_heuristic(sb, root.side) + (b == best_move ? 0.5 : 0.0) - 0.003 * std::abs(b - 4);
                    return va > vb;
                });
                for (int col : root_moves) {
                    State after = apply_move(root, col);
                    double score;
                    if (after.winner == root.side) score = MATE;
                    else score = -negamax(after, depth - 1, -beta, -alpha, 1, 4);
                    if (score > iteration_best) { iteration_best = score; iteration_move = col; }
                    if (score > alpha) alpha = score;
                }
                best_move = iteration_move;
                best_score = iteration_best;
                out.depth = depth;
                if (best_score >= MATE - 32) break;
                if (Clock::now() >= deadline_) break;
            } catch (const Timeout &) {
                break;
            }
        }
        out.move = best_move;
        if (out.depth == 0) {
            State fallback_after = apply_move(root, best_move);
            out.score = std::max(-0.97, std::min(0.97, -evaluate_side(fallback_after)));
        } else {
            out.score = std::abs(best_score) > 100.0 ? best_score / MATE : best_score;
        }
        out.nodes = nodes_;
        out.qnodes = qnodes_;
        out.tt = tt_.size();
        finish(out);
        return out;
    }

private:
    using Clock = std::chrono::steady_clock;
    struct Timeout {};
    Clock::time_point started_, deadline_;
    std::uint64_t nodes_ = 0, qnodes_ = 0;
    std::unordered_map<U64, TTEntry> tt_;
    std::unordered_map<U64, double> eval_cache_;
    int killers_[MAX_PLY][2]{};
    int history_[2][W]{};

    void finish(Result &out) {
        out.ms = std::chrono::duration<double, std::milli>(Clock::now() - started_).count();
        out.nodes = nodes_ ? nodes_ : out.nodes;
        out.qnodes = qnodes_;
        out.tt = tt_.size();
    }

    inline U64 tt_key(const State &s, int extension) const {
        return s.hash ^ (U64(extension + 1) * 0x9e3779b97f4a7c15ULL);
    }

    double eval_cached(const State &s) {
        auto it = eval_cache_.find(s.hash);
        if (it != eval_cache_.end()) return it->second;
        double v = evaluate_side(s);
        eval_cache_.emplace(s.hash, v);
        return v;
    }

    double negamax(const State &s, int depth, double alpha, double beta, int ply, int extension_left) {
        ++nodes_;
        if ((nodes_ & 255ULL) == 0 && Clock::now() >= deadline_) throw Timeout{};
        if (s.winner) return -MATE + ply;
        if (s.ply >= CELLS) return 0.0;

        auto own_wins = winning_columns(s, s.side);
        if (!own_wins.empty()) return MATE - ply;
        auto enemy_wins = winning_columns(s, other(s.side));
        if (enemy_wins.size() >= 2) return -MATE + ply + 2;
        int forced = enemy_wins.size() == 1 ? enemy_wins.front() : -1;

        std::vector<int> moves;
        if (depth <= 0) {
            if (forced >= 0 && extension_left > 0) {
                moves.push_back(forced); ++qnodes_;
            } else if (extension_left > 0) {
                for (int c : legal_columns(s)) {
                    State a = apply_move(s, c);
                    if (a.winner == s.side) return MATE - (ply + 1);
                    if (!winning_columns(a, other(s.side)).empty()) continue;
                    if (winning_columns(a, s.side).size() >= 2) moves.push_back(c);
                }
                if (moves.empty()) { ++qnodes_; return eval_cached(s); }
                ++qnodes_;
            } else {
                ++qnodes_; return eval_cached(s);
            }
        } else {
            moves = forced >= 0 ? std::vector<int>{forced} : legal_columns(s);
        }
        if (moves.empty()) return 0.0;

        U64 key = tt_key(s, extension_left);
        auto found = tt_.find(key);
        int tt_move = -1;
        if (found != tt_.end()) {
            TTEntry &e = found->second;
            if (e.x == s.x && e.o == s.o && e.side == s.side && e.extension == extension_left) {
                tt_move = e.move;
                if (e.depth >= depth) {
                    if (e.flag == EXACT) return e.score;
                    if (e.flag == LOWER) alpha = std::max(alpha, e.score);
                    else if (e.flag == UPPER) beta = std::min(beta, e.score);
                    if (alpha >= beta) return e.score;
                }
            }
        }

        double original_alpha = alpha, original_beta = beta;
        int side_index = s.side == 1 ? 0 : 1;
        int k0 = killers_[std::min(ply, MAX_PLY - 1)][0];
        int k1 = killers_[std::min(ply, MAX_PLY - 1)][1];
        std::vector<Candidate> ordered;
        ordered.reserve(moves.size());
        for (int col : moves) {
            State a = apply_move(s, col);
            double order;
            if (a.winner == s.side) order = MATE;
            else {
                auto enemy_reply_wins = winning_columns(a, other(s.side));
                if (!enemy_reply_wins.empty()) order = -MATE - 80.0 * enemy_reply_wins.size();
                else {
                    int forks = static_cast<int>(winning_columns(a, s.side).size());
                    order = 0.10 * strategic_heuristic(a, s.side) + 0.025 * forks + 0.003 * (4 - std::abs(col - 4));
                }
            }
            if (col == tt_move) order += 100000.0;
            if (col == k0) order += 0.02;
            else if (col == k1) order += 0.01;
            order += history_[side_index][col] * 0.000001;
            ordered.push_back({order, col, a});
        }
        std::sort(ordered.begin(), ordered.end(), [](const Candidate &a, const Candidate &b) { return a.order > b.order; });

        double best = -std::numeric_limits<double>::infinity();
        int best_move = moves.front();
        for (const Candidate &m : ordered) {
            int next_depth = depth - 1;
            int next_extension = extension_left;
            if (depth <= 0) { next_depth = 0; next_extension = extension_left - 1; }
            double score = -negamax(m.after, next_depth, -beta, -alpha, ply + 1, next_extension);
            if (score > best) { best = score; best_move = m.col; }
            if (score > alpha) alpha = score;
            if (alpha >= beta) {
                if (forced < 0) {
                    int pi = std::min(ply, MAX_PLY - 1);
                    if (killers_[pi][0] != m.col) { killers_[pi][1] = killers_[pi][0]; killers_[pi][0] = m.col; }
                    history_[side_index][m.col] = std::min(1000000, history_[side_index][m.col] + depth * depth + 1);
                }
                break;
            }
        }
        int flag = best <= original_alpha ? UPPER : (best >= original_beta ? LOWER : EXACT);
        auto old = tt_.find(key);
        if (old == tt_.end() || old->second.depth <= depth) {
            TTEntry e;
            e.x = s.x; e.o = s.o; e.side = s.side; e.extension = extension_left;
            e.depth = depth; e.flag = flag; e.move = best_move; e.score = best;
            tt_[key] = e;
        }
        return best;
    }
};

bool parse_state(const std::string &xs, const std::string &os, int side, State &s) {
    try {
        s.x = std::stoull(xs, nullptr, 16);
        s.o = std::stoull(os, nullptr, 16);
    } catch (...) { return false; }
    if ((s.x & s.o) != 0 || side < 1 || side > 2) return false;
    s.side = side;
    s.ply = __builtin_popcountll(s.x | s.o);
    for (int c = 0; c < W; ++c) {
        bool gap = false;
        for (int r = 0; r < H; ++r) {
            U64 b = bit_at(c, r);
            bool occupied = ((s.x | s.o) & b) != 0;
            if (!occupied) gap = true;
            else {
                if (gap) return false;
                s.h[c]++;
            }
        }
    }
    U64 h = 0;
    U64 xx = s.x, oo = s.o;
    while (xx) { int p = __builtin_ctzll(xx); h ^= zobrist[0][p]; xx &= xx - 1; }
    while (oo) { int p = __builtin_ctzll(oo); h ^= zobrist[1][p]; oo &= oo - 1; }
    if (side == 2) h ^= zobrist_side;
    s.hash = h;
    return true;
}

} // namespace g5

int main(int argc, char **argv) {
    using namespace g5;
    if (argc != 3) {
        std::cerr << "usage: gravity_native_engine <model.bin> <patterns.bin>\n";
        return 2;
    }
    try {
        init_windows(); init_zobrist(); init_swap_code();
        if (!load_patterns(argv[2])) throw std::runtime_error("could not load pattern table");
        if (!load_model(argv[1])) throw std::runtime_error("could not load compatible N-tuple model");
        std::cout << "READY " << trained_games << " " << training_steps << "\n";
        std::cout.flush();
        std::string line;
        while (std::getline(std::cin, line)) {
            if (line == "QUIT") break;
            std::istringstream in(line);
            std::string xs, os;
            int side = 0, budget_ms = 0;
            if (!(in >> xs >> os >> side >> budget_ms)) {
                std::cout << "ERR input\n"; std::cout.flush(); continue;
            }
            State s;
            if (!parse_state(xs, os, side, s) || budget_ms <= 0) {
                std::cout << "ERR state\n"; std::cout.flush(); continue;
            }
            double seconds = std::max(0.05, std::min(5.5, budget_ms / 1000.0));
            Search search(seconds);
            auto r = search.run(s);
            std::cout << r.move << " " << std::setprecision(9) << r.score << " " << r.depth << " "
                      << r.nodes << " " << r.qnodes << " " << std::fixed << std::setprecision(2) << r.ms << " " << r.tt << "\n";
            std::cout.flush();
        }
    } catch (const std::exception &e) {
        std::cerr << "NATIVE_FATAL: " << e.what() << "\n";
        return 3;
    }
    return 0;
}
