// Five in Gravity — High-Speed 9x7 Connect-5 Bitboard Search Engine (v3)
// Compile: g++ -O3 -march=native -DNDEBUG -std=c++17 -pthread engine/connect5_engine.cpp -o engine/connect5_engine

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace c5 {

using u128 = unsigned __int128;
using Clock = std::chrono::steady_clock;

constexpr int W = 9;
constexpr int H = 7;
constexpr int STRIDE = 8;
constexpr int CONNECT = 5;
constexpr int CELLS = W * H;          // 63
constexpr int NUM_WINDOWS = 92;
constexpr int MAX_PLY = 64;
constexpr int MATE = 100000;
constexpr int MATE_BOUND = 90000;
constexpr int COL_ORDER[W] = {4, 3, 5, 2, 6, 1, 7, 0, 8};

constexpr uint64_t WIN_ALL_LO = ~0ULL;
constexpr uint32_t WIN_ALL_HI = (1U << (NUM_WINDOWS - 64)) - 1U; // 28 bits

constexpr u128 make_board_mask() {
    u128 m = 0;
    for (int c = 0; c < W; ++c) {
        m |= (u128(0x7FULL) << (c * STRIDE));
    }
    return m;
}

constexpr u128 make_bottom_mask() {
    u128 m = 0;
    for (int c = 0; c < W; ++c) {
        m |= (u128(1ULL) << (c * STRIDE));
    }
    return m;
}

constexpr u128 make_even_rows_mask() {
    u128 m = 0;
    for (int c = 0; c < W; ++c) {
        m |= (u128(0x55ULL) << (c * STRIDE)); // rows 0, 2, 4, 6
    }
    return m;
}

constexpr u128 BOARD_MASK = make_board_mask();
constexpr u128 BOTTOM_MASK = make_bottom_mask();
constexpr u128 EVEN_ROWS_MASK = make_even_rows_mask();
constexpr u128 ODD_ROWS_MASK = BOARD_MASK ^ EVEN_ROWS_MASK;

inline int popcount128(u128 x) {
    uint64_t lo = static_cast<uint64_t>(x);
    uint64_t hi = static_cast<uint64_t>(x >> 64);
    return __builtin_popcountll(lo) + __builtin_popcountll(hi);
}

inline int ctz128(u128 x) {
    uint64_t lo = static_cast<uint64_t>(x);
    if (lo != 0) return __builtin_ctzll(lo);
    uint64_t hi = static_cast<uint64_t>(x >> 64);
    return 64 + __builtin_ctzll(hi);
}

inline u128 bit_at(int c, int r) {
    return u128(1ULL) << (c * STRIDE + r);
}

inline bool has_won(u128 p) {
    const int dirs[4] = {1, 8, 9, 7};
    for (int d : dirs) {
        u128 m = p & (p >> d);
        u128 m2 = m & (m >> (2 * d));
        if (m2 & (p >> (4 * d))) return true;
    }
    return false;
}

inline u128 compute_threats(u128 p, u128 empty) {
    u128 t = 0;
    const int dirs[4] = {1, 8, 9, 7};
    for (int d : dirs) {
        u128 p1 = p & (p >> d);
        u128 p2 = p1 & (p1 >> (2 * d));
        u128 p3 = p1 & (p >> (2 * d));
        t |= (p2 << (4 * d));
        t |= (p2 >> d);
        t |= ((p3 & (p >> (4 * d))) << (3 * d));
        t |= ((p & (p3 >> (2 * d))) << d);
        t |= ((p1 & (p1 >> (3 * d))) << (2 * d));
    }
    return t & empty;
}

struct WinMask {
    uint64_t lo = 0;
    uint32_t hi = 0;

    inline bool any() const { return (lo | hi) != 0; }
    inline int popcount() const {
        return __builtin_popcountll(lo) + __builtin_popcount(hi);
    }
};

struct Tables {
    u128 win_masks[NUM_WINDOWS]{};
    int cell_pst[W][H]{};
    uint64_t zobrist[2][W][H]{};
    int window_count[W][H]{};
    int window_center_weight[NUM_WINDOWS]{};
    uint8_t win_cells[NUM_WINDOWS][CONNECT]{};
    uint64_t cell_win_lo[W][H]{};
    uint32_t cell_win_hi[W][H]{};

    Tables() {
        const int dirs[4][2] = {{1, 0}, {0, 1}, {1, 1}, {1, -1}};
        int idx = 0;
        for (int c = 0; c < W; ++c) {
            for (int r = 0; r < H; ++r) {
                for (int di = 0; di < 4; ++di) {
                    int dc = dirs[di][0], dr = dirs[di][1];
                    int ec = c + (CONNECT - 1) * dc;
                    int er = r + (CONNECT - 1) * dr;
                    if (ec >= 0 && ec < W && er >= 0 && er < H) {
                        u128 m = 0;
                        int cw = 0;
                        for (int k = 0; k < CONNECT; ++k) {
                            int cc = c + k * dc;
                            int rr = r + k * dr;
                            m |= bit_at(cc, rr);
                            win_cells[idx][k] = static_cast<uint8_t>(cc * H + rr);
                            window_count[cc][rr]++;
                            cw += (4 - std::abs(cc - 4));
                            if (idx < 64) {
                                cell_win_lo[cc][rr] |= (1ULL << idx);
                            } else {
                                cell_win_hi[cc][rr] |= (1U << (idx - 64));
                            }
                        }
                        win_masks[idx] = m;
                        window_center_weight[idx] = cw;
                        idx++;
                    }
                }
            }
        }

        // Positional PST (EA center column bias * 5)
        for (int c = 0; c < W; ++c) {
            int col_center = 4 - std::abs(c - 4);
            for (int r = 0; r < H; ++r) {
                int row_center = 3 - std::abs(r - 3);
                cell_pst[c][r] = window_count[c][r] * 3 + col_center * 5 + row_center * 2 + (H - 1 - r);
            }
        }

        // Deterministic SplitMix64 Zobrist keys
        uint64_t seed = 0x9E3779B97F4A7C15ULL;
        auto next_rand = [&]() -> uint64_t {
            seed += 0x9E3779B97F4A7C15ULL;
            uint64_t z = seed;
            z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
            z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
            return z ^ (z >> 31);
        };
        for (int p = 0; p < 2; ++p) {
            for (int c = 0; c < W; ++c) {
                for (int r = 0; r < H; ++r) {
                    zobrist[p][c][r] = next_rand();
                }
            }
        }
    }
};

const Tables TABLES;

// Lockless 4-way Set-Associative Transposition Table (64-byte aligned buckets)
enum TTBound : uint8_t {
    TT_NONE = 0,
    TT_EXACT = 1,
    TT_LOWER = 2,
    TT_UPPER = 3
};

struct TTEntry {
    uint64_t key_xor;
    uint64_t data;
};

static inline uint64_t pack_tt_data(int32_t score, int8_t depth, uint8_t bound, uint8_t gen, uint8_t best_move) {
    uint64_t u_score = static_cast<uint32_t>(score);
    uint64_t u_depth = static_cast<uint8_t>(depth);
    uint64_t bg = static_cast<uint8_t>((bound & 0x03) | ((gen & 0x3F) << 2));
    uint64_t u_move = best_move;
    return u_score | (u_depth << 32) | (bg << 40) | (u_move << 48);
}

static inline void unpack_tt_data(uint64_t data, int32_t& score, int8_t& depth, uint8_t& bound, uint8_t& gen, uint8_t& best_move) {
    score = static_cast<int32_t>(static_cast<uint32_t>(data & 0xFFFFFFFFULL));
    depth = static_cast<int8_t>(static_cast<uint8_t>((data >> 32) & 0xFF));
    uint8_t bg = static_cast<uint8_t>((data >> 40) & 0xFF);
    bound = bg & 0x03;
    gen = (bg >> 2) & 0x3F;
    best_move = static_cast<uint8_t>((data >> 48) & 0xFF);
}

struct alignas(64) TTBucket {
    TTEntry slots[4];
};

class TranspositionTable {
public:
    explicit TranspositionTable(size_t mb = 64) {
        resize(mb);
    }

    void resize(size_t mb) {
        size_t bytes = std::max<size_t>(mb, 4) * 1024ULL * 1024ULL;
        size_t num_buckets = bytes / sizeof(TTBucket);
        size_t p2 = 1;
        while ((p2 << 1) <= num_buckets) p2 <<= 1;
        buckets_.assign(p2, TTBucket{});
        mask_ = p2 - 1;
        gen_ = 1;
    }

    void clear() {
        std::memset(buckets_.data(), 0, buckets_.size() * sizeof(TTBucket));
        gen_ = 1;
    }

    void next_generation() {
        gen_ = static_cast<uint8_t>((gen_ + 1) & 0x3F);
        if (gen_ == 0) gen_ = 1;
    }

    inline bool probe(uint64_t key, int ply, int8_t& out_depth, int32_t& out_score, uint8_t& out_bound, uint8_t& out_move) const {
        const TTBucket& bucket = buckets_[key & mask_];
        for (int i = 0; i < 4; ++i) {
            uint64_t d = __atomic_load_n(&bucket.slots[i].data, __ATOMIC_RELAXED);
            uint64_t kx = __atomic_load_n(&bucket.slots[i].key_xor, __ATOMIC_RELAXED);
            if ((kx ^ d) == key) {
                uint8_t g = 0;
                unpack_tt_data(d, out_score, out_depth, out_bound, g, out_move);
                if (out_bound == TT_NONE) continue;
                if (out_score >= MATE_BOUND) out_score -= ply;
                else if (out_score <= -MATE_BOUND) out_score += ply;
                return true;
            }
        }
        return false;
    }

    inline void store(uint64_t key, int ply, int32_t score, int8_t depth, uint8_t bound, uint8_t best_move) {
        int32_t stored_score = score;
        if (stored_score >= MATE_BOUND) stored_score += ply;
        else if (stored_score <= -MATE_BOUND) stored_score -= ply;

        TTBucket& bucket = buckets_[key & mask_];
        int replace_idx = 0;
        int worst_value = 1000000;
        for (int i = 0; i < 4; ++i) {
            uint64_t d = __atomic_load_n(&bucket.slots[i].data, __ATOMIC_RELAXED);
            uint64_t kx = __atomic_load_n(&bucket.slots[i].key_xor, __ATOMIC_RELAXED);
            if ((kx ^ d) == key) {
                int32_t es = 0;
                int8_t ed = 0;
                uint8_t eb = 0, eg = 0, em = 0;
                unpack_tt_data(d, es, ed, eb, eg, em);
                if (eg == gen_) {
                    if (depth == 0 && ed >= 1) return;
                    if (ed > depth + 1 && !(bound == TT_EXACT && eb != TT_EXACT && ed <= depth + 2)) {
                        return;
                    }
                }
                if (best_move >= W) best_move = em;
                replace_idx = i;
                break;
            }
            if (d == 0) {
                replace_idx = i;
                break;
            }
            int32_t es = 0;
            int8_t ed = 0;
            uint8_t eb = 0, eg = 0, em = 0;
            unpack_tt_data(d, es, ed, eb, eg, em);
            int age = static_cast<int>((gen_ - eg) & 0x3F);
            int val = static_cast<int>(ed) * 8 - age * 16 + (eb == TT_EXACT ? 6 : 0);
            if (val < worst_value) {
                worst_value = val;
                replace_idx = i;
            }
        }
        uint64_t nd = pack_tt_data(stored_score, depth, bound, gen_, best_move);
        __atomic_store_n(&bucket.slots[replace_idx].data, nd, __ATOMIC_RELAXED);
        __atomic_store_n(&bucket.slots[replace_idx].key_xor, key ^ nd, __ATOMIC_RELAXED);
    }

private:
    std::vector<TTBucket> buckets_;
    size_t mask_ = 0;
    uint8_t gen_ = 1;
};

struct EvalCache {
    static constexpr size_t SIZE = 65536;
    static constexpr size_t MASK = SIZE - 1;
    struct Entry {
        uint64_t key = 0;
        int32_t score = 0;
        uint32_t valid = 0;
    };
    Entry entries[SIZE]{};

    inline void clear() {
        std::memset(entries, 0, sizeof(entries));
    }

    inline bool probe(uint64_t key, int& out_score) const {
        const Entry& e = entries[key & MASK];
        if (e.valid && e.key == key) {
            out_score = e.score;
            return true;
        }
        return false;
    }

    inline void store(uint64_t key, int score) {
        Entry& e = entries[key & MASK];
        e.key = key;
        e.score = score;
        e.valid = 1;
    }
};

struct Position {
    u128 bb[2]{0, 0};
    uint8_t heights[W]{};
    uint64_t hash = 0;
    uint64_t mirror_hash = 0;
    int ply = 0;
    int to_move = 0;
    int pst_diff[2]{0, 0};
    int last_move = -1;

    WinMask alive[2]{{WIN_ALL_LO, WIN_ALL_HI}, {WIN_ALL_LO, WIN_ALL_HI}};
    WinMask w1_mask[2]{};
    WinMask w2_mask[2]{};
    WinMask w3_mask[2]{};
    WinMask w4_mask[2]{};
    WinMask w5_mask[2]{};

    void reset() {
        bb[0] = 0;
        bb[1] = 0;
        std::memset(heights, 0, sizeof(heights));
        hash = 0;
        mirror_hash = 0;
        ply = 0;
        to_move = 0;
        pst_diff[0] = 0;
        pst_diff[1] = 0;
        last_move = -1;
        alive[0] = {WIN_ALL_LO, WIN_ALL_HI};
        alive[1] = {WIN_ALL_LO, WIN_ALL_HI};
        std::memset(w1_mask, 0, sizeof(w1_mask));
        std::memset(w2_mask, 0, sizeof(w2_mask));
        std::memset(w3_mask, 0, sizeof(w3_mask));
        std::memset(w4_mask, 0, sizeof(w4_mask));
        std::memset(w5_mask, 0, sizeof(w5_mask));
    }

    inline bool can_play(int col) const {
        return col >= 0 && col < W && heights[col] < H;
    }

    inline WinMask make_move(int col) {
        const int r = heights[col];
        const int me = to_move;
        const int o = me ^ 1;
        const WinMask prev_alive_o = alive[o];

        const u128 b = bit_at(col, r);
        bb[me] |= b;
        heights[col]++;
        hash ^= TABLES.zobrist[me][col][r];
        mirror_hash ^= TABLES.zobrist[me][W - 1 - col][r];
        pst_diff[me] += TABLES.cell_pst[col][r];

        const uint64_t mlo = TABLES.cell_win_lo[col][r];
        const uint32_t mhi = TABLES.cell_win_hi[col][r];

        alive[o].lo &= ~mlo;
        alive[o].hi &= ~mhi;

        {
            const uint64_t t5 = w5_mask[me].lo & mlo;
            const uint64_t t4 = w4_mask[me].lo & mlo;
            const uint64_t t3 = w3_mask[me].lo & mlo;
            const uint64_t t2 = w2_mask[me].lo & mlo;
            const uint64_t t1 = w1_mask[me].lo & mlo;
            const uint64_t t0 = mlo ^ (t1 | t2 | t3 | t4 | t5);
            w5_mask[me].lo |= t4;
            w4_mask[me].lo = (w4_mask[me].lo ^ t4) | t3;
            w3_mask[me].lo = (w3_mask[me].lo ^ t3) | t2;
            w2_mask[me].lo = (w2_mask[me].lo ^ t2) | t1;
            w1_mask[me].lo = (w1_mask[me].lo ^ t1) | t0;
        }
        {
            const uint32_t t5 = w5_mask[me].hi & mhi;
            const uint32_t t4 = w4_mask[me].hi & mhi;
            const uint32_t t3 = w3_mask[me].hi & mhi;
            const uint32_t t2 = w2_mask[me].hi & mhi;
            const uint32_t t1 = w1_mask[me].hi & mhi;
            const uint32_t t0 = mhi ^ (t1 | t2 | t3 | t4 | t5);
            w5_mask[me].hi |= t4;
            w4_mask[me].hi = (w4_mask[me].hi ^ t4) | t3;
            w3_mask[me].hi = (w3_mask[me].hi ^ t3) | t2;
            w2_mask[me].hi = (w2_mask[me].hi ^ t2) | t1;
            w1_mask[me].hi = (w1_mask[me].hi ^ t1) | t0;
        }

        to_move = o;
        ply++;
        last_move = col;
        return prev_alive_o;
    }

    inline void unmake_move(int col, int prev_last_move, WinMask prev_alive_o) {
        to_move ^= 1;
        ply--;
        heights[col]--;
        const int r = heights[col];
        const int me = to_move;
        const int o = me ^ 1;

        alive[o] = prev_alive_o;

        const uint64_t mlo = TABLES.cell_win_lo[col][r];
        const uint32_t mhi = TABLES.cell_win_hi[col][r];

        {
            const uint64_t u5 = w5_mask[me].lo & mlo;
            const uint64_t u4 = w4_mask[me].lo & mlo;
            const uint64_t u3 = w3_mask[me].lo & mlo;
            const uint64_t u2 = w2_mask[me].lo & mlo;
            const uint64_t u1 = w1_mask[me].lo & mlo;
            w5_mask[me].lo ^= u5;
            w4_mask[me].lo = (w4_mask[me].lo ^ u4) | u5;
            w3_mask[me].lo = (w3_mask[me].lo ^ u3) | u4;
            w2_mask[me].lo = (w2_mask[me].lo ^ u2) | u3;
            w1_mask[me].lo = (w1_mask[me].lo ^ u1) | u2;
        }
        {
            const uint32_t u5 = w5_mask[me].hi & mhi;
            const uint32_t u4 = w4_mask[me].hi & mhi;
            const uint32_t u3 = w3_mask[me].hi & mhi;
            const uint32_t u2 = w2_mask[me].hi & mhi;
            const uint32_t u1 = w1_mask[me].hi & mhi;
            w5_mask[me].hi ^= u5;
            w4_mask[me].hi = (w4_mask[me].hi ^ u4) | u5;
            w3_mask[me].hi = (w3_mask[me].hi ^ u3) | u4;
            w2_mask[me].hi = (w2_mask[me].hi ^ u2) | u3;
            w1_mask[me].hi = (w1_mask[me].hi ^ u1) | u2;
        }

        const u128 b = bit_at(col, r);
        bb[me] ^= b;
        hash ^= TABLES.zobrist[me][col][r];
        mirror_hash ^= TABLES.zobrist[me][W - 1 - col][r];
        pst_diff[me] -= TABLES.cell_pst[col][r];
        last_move = prev_last_move;
    }

    inline WinMask live_w1(int p) const {
        return {w1_mask[p].lo & alive[p].lo, w1_mask[p].hi & alive[p].hi};
    }
    inline WinMask live_w2(int p) const {
        return {w2_mask[p].lo & alive[p].lo, w2_mask[p].hi & alive[p].hi};
    }
    inline WinMask live_w3(int p) const {
        return {w3_mask[p].lo & alive[p].lo, w3_mask[p].hi & alive[p].hi};
    }
    inline WinMask live_w4(int p) const {
        return {w4_mask[p].lo & alive[p].lo, w4_mask[p].hi & alive[p].hi};
    }

    inline u128 threats_from_w4(int p, u128 empty) const {
        uint64_t lo = w4_mask[p].lo & alive[p].lo;
        uint32_t hi = w4_mask[p].hi & alive[p].hi;
        u128 t = 0;
        while (lo) {
            int i = __builtin_ctzll(lo);
            lo &= lo - 1;
            t |= TABLES.win_masks[i];
        }
        while (hi) {
            int i = __builtin_ctz(hi);
            hi &= hi - 1;
            t |= TABLES.win_masks[64 + i];
        }
        return t & empty;
    }

    inline u128 w3_empty_cells(int p, u128 empty) const {
        uint64_t lo = w3_mask[p].lo & alive[p].lo;
        uint32_t hi = w3_mask[p].hi & alive[p].hi;
        u128 mask = 0;
        while (lo) {
            int i = __builtin_ctzll(lo);
            lo &= lo - 1;
            mask |= TABLES.win_masks[i];
        }
        while (hi) {
            int i = __builtin_ctz(hi);
            hi &= hi - 1;
            mask |= TABLES.win_masks[64 + i];
        }
        return mask & empty;
    }

    inline void w3_cell_masks(int p, u128 empty, u128& out_any, u128& out_multi) const {
        uint64_t lo = w3_mask[p].lo & alive[p].lo;
        uint32_t hi = w3_mask[p].hi & alive[p].hi;
        u128 a = 0, m = 0;
        while (lo) {
            int i = __builtin_ctzll(lo);
            lo &= lo - 1;
            u128 e = TABLES.win_masks[i] & empty;
            m |= (a & e);
            a |= e;
        }
        while (hi) {
            int i = __builtin_ctz(hi);
            hi &= hi - 1;
            u128 e = TABLES.win_masks[64 + i] & empty;
            m |= (a & e);
            a |= e;
        }
        out_any = a;
        out_multi = m;
    }

    inline u128 new_threats_on_move(int p, int col, int r, u128 old_threats, u128 new_empty) const {
        uint64_t lo = w3_mask[p].lo & alive[p].lo & TABLES.cell_win_lo[col][r];
        uint32_t hi = w3_mask[p].hi & alive[p].hi & TABLES.cell_win_hi[col][r];
        u128 t = old_threats & new_empty;
        while (lo) {
            int i = __builtin_ctzll(lo);
            lo &= lo - 1;
            t |= TABLES.win_masks[i];
        }
        while (hi) {
            int i = __builtin_ctz(hi);
            hi &= hi - 1;
            t |= TABLES.win_masks[64 + i];
        }
        return t & new_empty;
    }

    inline uint64_t canonical_key(bool& is_mirrored) const {
        if (mirror_hash < hash) {
            is_mirrored = true;
            return mirror_hash ^ (static_cast<uint64_t>(to_move) * 0xA0761D6478BD642FULL);
        }
        is_mirrored = false;
        return hash ^ (static_cast<uint64_t>(to_move) * 0xA0761D6478BD642FULL);
    }
};

// Fast incremental static evaluation from perspective of pos.to_move (EA architecture)
inline int evaluate_full(const Position& pos, u128 my_threats, u128 opp_threats) {
    const int me_idx = pos.to_move;
    const int opp_idx = me_idx ^ 1;
    const u128 me = pos.bb[me_idx];
    const u128 opp = pos.bb[opp_idx];
    const u128 occ = me | opp;
    const u128 empty = BOARD_MASK ^ occ;
    const u128 playable_now = (occ + BOTTOM_MASK) & empty;

    const int me_par = me_idx;
    const int opp_par = opp_idx;
    const u128 my_par_mask = (me_par == 0) ? EVEN_ROWS_MASK : ODD_ROWS_MASK;
    const u128 opp_par_mask = (opp_par == 0) ? EVEN_ROWS_MASK : ODD_ROWS_MASK;

    int score = (pos.pst_diff[me_idx] - pos.pst_diff[opp_idx]) + 26;

    // Poison squares (playing directly below an immediate opponent threat)
    const u128 my_poison = (opp_threats >> 1) & empty;
    const u128 opp_poison = (my_threats >> 1) & empty;
    if (my_poison || opp_poison) {
        score += (popcount128(opp_poison) - popcount128(my_poison)) * 22;
    }

    // Threat matrix + Allis column-lowest parity dominance across columns
    static constexpr int DIST_VAL[7] = {395, 230, 140, 86, 54, 34, 22};
    int my_threat_cols = 0;
    int opp_threat_cols = 0;
    int my_stacked = 0;
    int opp_stacked = 0;
    int my_dom_par_cols = 0;
    int opp_dom_par_cols = 0;

    if (my_threats | opp_threats) {
        for (int c = 0; c < W; ++c) {
            const int shift = c * STRIDE;
            uint32_t mt = static_cast<uint32_t>((my_threats >> shift) & 0x7FU);
            uint32_t ot = static_cast<uint32_t>((opp_threats >> shift) & 0x7FU);
            if ((mt | ot) == 0) continue;

            const int h = pos.heights[c];
            int my_low = mt ? __builtin_ctz(mt) : 99;
            int opp_low = ot ? __builtin_ctz(ot) : 99;

            uint32_t m_stack = mt & (mt >> 1);
            if (m_stack) {
                my_stacked++;
                int d = std::max(0, __builtin_ctz(m_stack) - h);
                score += 680 + (d <= 1 ? 360 : (d == 2 ? 200 : 0));
            }
            uint32_t o_stack = ot & (ot >> 1);
            if (o_stack) {
                opp_stacked++;
                int d = std::max(0, __builtin_ctz(o_stack) - h);
                score -= 680 + (d <= 1 ? 360 : (d == 2 ? 200 : 0));
            }

            const int o_stk_r = o_stack ? __builtin_ctz(o_stack) : 99;
            const int m_stk_r = m_stack ? __builtin_ctz(m_stack) : 99;
            if (mt) {
                if (my_low <= o_stk_r) {
                    my_threat_cols++;
                    if (my_low < opp_low && (my_low & 1) == me_par) {
                        my_dom_par_cols++;
                    }
                }
                uint32_t tmp = mt;
                while (tmp) {
                    int r = __builtin_ctz(tmp);
                    tmp &= tmp - 1;
                    if (r > o_stk_r) continue;
                    int dist = r - h;
                    int v = (dist >= 0 && dist < 7) ? DIST_VAL[dist] : 20;
                    if ((r & 1) == me_par) {
                        v += (r == my_low) ? 155 : 70;
                    }
                    if (opp_low < r) {
                        v = (v * 50) / 100;
                    }
                    score += v;
                }
            }

            if (ot) {
                if (opp_low <= m_stk_r) {
                    opp_threat_cols++;
                    if (opp_low < my_low && (opp_low & 1) == opp_par) {
                        opp_dom_par_cols++;
                    }
                }
                uint32_t tmp = ot;
                while (tmp) {
                    int r = __builtin_ctz(tmp);
                    tmp &= tmp - 1;
                    if (r > m_stk_r) continue;
                    int dist = r - h;
                    int v = (dist >= 0 && dist < 7) ? DIST_VAL[dist] : 20;
                    if ((r & 1) == opp_par) {
                        v += (r == opp_low) ? 155 : 70;
                    }
                    if (my_low < r) {
                        v = (v * 50) / 100;
                    }
                    score -= v;
                }
            }
        }
    }

    if (my_threat_cols >= 2) score += 95 * my_threat_cols;
    if (opp_threat_cols >= 2) score -= 95 * opp_threat_cols;
    score += (my_dom_par_cols - opp_dom_par_cols) * 60;
    if (my_dom_par_cols >= 2 && opp_dom_par_cols == 0) score += 260;
    else if (my_dom_par_cols >= 1 && opp_dom_par_cols == 0) score += 90;
    if (opp_dom_par_cols >= 2 && my_dom_par_cols == 0) score -= 260;
    else if (opp_dom_par_cols >= 1 && my_dom_par_cols == 0) score -= 90;

    if (my_stacked > 0 && opp_stacked == 0) score += 220;
    if (opp_stacked > 0 && my_stacked == 0) score -= 220;

    // 1-stone live windows
    score += (pos.live_w1(me_idx).popcount() - pos.live_w1(opp_idx).popcount()) * 3;

    // 2-stone live windows with parity alignment
    {
        auto p2m = [&](int i) {
            u128 e = TABLES.win_masks[i] & empty;
            score += 18 + TABLES.window_center_weight[i] + popcount128(e & my_par_mask) * 4;
        };
        auto p2o = [&](int i) {
            u128 e = TABLES.win_masks[i] & empty;
            score -= 18 + TABLES.window_center_weight[i] + popcount128(e & opp_par_mask) * 4;
        };
        WinMask m2 = pos.live_w2(me_idx);
        while (m2.lo) { int i = __builtin_ctzll(m2.lo); m2.lo &= m2.lo - 1; p2m(i); }
        while (m2.hi) { int i = __builtin_ctz(m2.hi); m2.hi &= m2.hi - 1; p2m(64 + i); }
        WinMask o2 = pos.live_w2(opp_idx);
        while (o2.lo) { int i = __builtin_ctzll(o2.lo); o2.lo &= o2.lo - 1; p2o(i); }
        while (o2.hi) { int i = __builtin_ctz(o2.hi); o2.hi &= o2.hi - 1; p2o(64 + i); }
    }

    // 3-stone live windows + overlap forks
    int my_3s = 0;
    int opp_3s = 0;
    u128 my_3_empty = 0;
    u128 my_3_overlap = 0;
    u128 opp_3_empty = 0;
    u128 opp_3_overlap = 0;

    {
        auto proc_m3 = [&](int i) {
            my_3s++;
            u128 e = TABLES.win_masks[i] & empty;
            my_3_overlap |= (my_3_empty & e);
            my_3_empty |= e;
            int i1 = ctz128(e);
            int i2 = ctz128(e & (e - 1));
            int c1 = i1 >> 3, r1 = i1 & 7;
            int c2 = i2 >> 3, r2 = i2 & 7;
            int d1 = r1 - pos.heights[c1];
            int d2 = r2 - pos.heights[c2];
            int dsum = d1 + d2;
            bool pm1 = ((r1 & 1) == me_par);
            bool pm2 = ((r2 & 1) == me_par);
            int val = 68 + TABLES.window_center_weight[i] * 3;
            if (d1 == 0 && d2 == 0) val += 150;
            else if (dsum == 1) val += (pm1 || pm2) ? 95 : 48;
            else if (d1 <= 1 && d2 <= 1) val += (pm1 || pm2) ? 65 : 0;
            else if (dsum == 2) val += (pm1 || pm2) ? 36 : 0;
            else if (dsum >= 4) val -= std::min(48, (dsum - 3) * 14);
            if (pm1 && pm2) {
                val += 40 + (dsum <= 4 ? (5 - dsum) * 8 : 0);
            } else if (pm1 || pm2) {
                val += 20;
            } else if (d1 >= 1 && d2 >= 1) {
                val -= 56;
            }
            if (val < 14) val = 14;
            score += val;
        };
        WinMask m3 = pos.live_w3(me_idx);
        while (m3.lo) { int idx = __builtin_ctzll(m3.lo); m3.lo &= m3.lo - 1; proc_m3(idx); }
        while (m3.hi) { int idx = __builtin_ctz(m3.hi); m3.hi &= m3.hi - 1; proc_m3(64 + idx); }
    }
    {
        auto proc_o3 = [&](int i) {
            opp_3s++;
            u128 e = TABLES.win_masks[i] & empty;
            opp_3_overlap |= (opp_3_empty & e);
            opp_3_empty |= e;
            int i1 = ctz128(e);
            int i2 = ctz128(e & (e - 1));
            int c1 = i1 >> 3, r1 = i1 & 7;
            int c2 = i2 >> 3, r2 = i2 & 7;
            int d1 = r1 - pos.heights[c1];
            int d2 = r2 - pos.heights[c2];
            int dsum = d1 + d2;
            bool pm1 = ((r1 & 1) == opp_par);
            bool pm2 = ((r2 & 1) == opp_par);
            int val = 68 + TABLES.window_center_weight[i] * 3;
            if (d1 == 0 && d2 == 0) val += 150;
            else if (dsum == 1) val += (pm1 || pm2) ? 95 : 48;
            else if (d1 <= 1 && d2 <= 1) val += (pm1 || pm2) ? 65 : 0;
            else if (dsum == 2) val += (pm1 || pm2) ? 36 : 0;
            else if (dsum >= 4) val -= std::min(48, (dsum - 3) * 14);
            if (pm1 && pm2) {
                val += 40 + (dsum <= 4 ? (5 - dsum) * 8 : 0);
            } else if (pm1 || pm2) {
                val += 20;
            } else if (d1 >= 1 && d2 >= 1) {
                val -= 56;
            }
            if (val < 14) val = 14;
            score -= val;
        };
        WinMask o3 = pos.live_w3(opp_idx);
        while (o3.lo) { int idx = __builtin_ctzll(o3.lo); o3.lo &= o3.lo - 1; proc_o3(idx); }
        while (o3.hi) { int idx = __builtin_ctz(o3.hi); o3.hi &= o3.hi - 1; proc_o3(64 + idx); }
    }

    if (my_3_overlap) {
        u128 clean_m = my_3_overlap & ~opp_3_empty;
        u128 cont_m = my_3_overlap & opp_3_empty;
        score += popcount128(clean_m) * 68 + popcount128(cont_m) * 22;
        score += popcount128(clean_m & my_par_mask) * 24;
        int mp_safe = popcount128(my_3_overlap & playable_now & ~my_poison);
        int mp_pois = popcount128(my_3_overlap & playable_now & my_poison);
        score += mp_safe * 165 + mp_pois * 60;
        score += popcount128(clean_m & (playable_now << 1)) * 55;
    }
    if (opp_3_overlap) {
        u128 clean_o = opp_3_overlap & ~my_3_empty;
        u128 cont_o = opp_3_overlap & my_3_empty;
        score -= popcount128(clean_o) * 68 + popcount128(cont_o) * 22;
        score -= popcount128(clean_o & opp_par_mask) * 24;
        int op_safe = popcount128(opp_3_overlap & playable_now & ~my_poison);
        int op_pois = popcount128(opp_3_overlap & playable_now & my_poison);
        if (op_safe >= 1) score -= 140 + (op_safe - 1) * 200;
        score -= op_pois * 200;
        score -= popcount128(clean_o & (playable_now << 1)) * 50;
    }

    score += (my_3s - opp_3s) * 22;
    return score;
}

struct SearchLimits {
    Clock::time_point start_time;
    int64_t hard_limit_ms = 5500;
    int max_depth = 64;
};

struct SharedControl {
    std::atomic<bool> stop{false};
    SearchLimits limits;
};

static constexpr size_t BAD_POS_CAP = 16384;

struct BadPosSlot {
    uint64_t key = 0;
    int32_t bias = 0;
};

struct SearchWorker {
    int tid = 0;
    Position pos;
    TranspositionTable* tt = nullptr;
    SharedControl* ctrl = nullptr;
    const BadPosSlot* bad_table = nullptr;
    const uint64_t* bad_bloom = nullptr;
    uint64_t local_nodes = 0;
    uint64_t local_qnodes = 0;
    int killers[MAX_PLY + 4][2]{};
    int history[2][W][H]{};
    int countermove[2][W][H]{};
    EvalCache eval_cache;

    SearchWorker() {
        clear_heuristics();
    }

    void clear_heuristics() {
        std::memset(killers, -1, sizeof(killers));
        std::memset(history, 0, sizeof(history));
        std::memset(countermove, -1, sizeof(countermove));
        eval_cache.clear();
    }

    void prepare_search(
        int worker_id,
        const Position& root_pos,
        TranspositionTable* table,
        SharedControl* control,
        const BadPosSlot* bp_table = nullptr,
        const uint64_t* bp_bloom = nullptr
    ) {
        tid = worker_id;
        pos = root_pos;
        tt = table;
        ctrl = control;
        bad_table = bp_table;
        bad_bloom = bp_bloom;
        local_nodes = 0;
        local_qnodes = 0;
        std::memset(killers, -1, sizeof(killers));
        for (int p = 0; p < 2; ++p)
            for (int c = 0; c < W; ++c)
                for (int r = 0; r < H; ++r)
                    history[p][c][r] >>= 2;
    }

    inline int probe_bad_pos(uint64_t key) const {
        if (!bad_bloom) return 0;
        if (((bad_bloom[(key >> 6) & 15] >> (key & 63)) & 1ULL) == 0) return 0;
        size_t idx = static_cast<size_t>(key) & (BAD_POS_CAP - 1);
        for (size_t step = 0; step < 8; ++step) {
            const BadPosSlot& s = bad_table[(idx + step) & (BAD_POS_CAP - 1)];
            if (s.bias == 0) return 0;
            if (s.key == key) return s.bias;
        }
        return 0;
    }

    inline int eval_cached(uint64_t key, u128 my_threats, u128 opp_threats) {
        int cached = 0;
        if (eval_cache.probe(key, cached)) return cached;
        int sc = evaluate_full(pos, my_threats, opp_threats);
        eval_cache.store(key, sc);
        return sc;
    }

    inline bool check_time() {
        if ((local_nodes & 2047ULL) == 0) {
            if (ctrl->stop.load(std::memory_order_relaxed)) return true;
            if (tid == 0) {
                auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                    Clock::now() - ctrl->limits.start_time).count();
                if (elapsed >= ctrl->limits.hard_limit_ms) {
                    ctrl->stop.store(true, std::memory_order_relaxed);
                    return true;
                }
            }
        }
        return ctrl->stop.load(std::memory_order_relaxed);
    }

    // Forcing threat quiescence search with TT caching (T2_EA)
    int qsearch(int alpha, int beta, int ply, int qply) {
        local_nodes++;
        local_qnodes++;
        if (check_time()) return 0;
        if (pos.ply >= CELLS) return 0;

        const int me_idx = pos.to_move;
        const int opp_idx = me_idx ^ 1;
        const u128 me = pos.bb[me_idx];
        const u128 opp = pos.bb[opp_idx];
        const u128 occ = me | opp;
        const u128 empty = BOARD_MASK ^ occ;
        const u128 playable = (occ + BOTTOM_MASK) & empty;
        const u128 my_threats = pos.threats_from_w4(me_idx, empty);

        if (my_threats & playable) {
            return MATE - ply;
        }

        const u128 opp_threats = pos.threats_from_w4(opp_idx, empty);
        const u128 opp_winning = opp_threats & playable;
        const int opp_win_cnt = popcount128(opp_winning);

        if (opp_win_cnt >= 2) {
            return -(MATE - (ply + 1));
        }

        if (opp_win_cnt == 1) {
            if (opp_winning & (opp_threats >> 1)) {
                return -(MATE - (ply + 1));
            }
            if (qply >= 16 || ply >= MAX_PLY - 1) {
                return evaluate_full(pos, my_threats, opp_threats) - 180;
            }
            int sq = ctz128(opp_winning);
            int c = sq >> 3;
            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(c);
            int score = -qsearch(-beta, -alpha, ply + 1, qply + 1);
            pos.unmake_move(c, prev_last, prev_a);
            return score;
        }

        bool is_mirrored = false;
        const uint64_t key = pos.canonical_key(is_mirrored);
        int32_t tt_score = 0;
        int8_t tt_depth = -1;
        uint8_t tt_bound = TT_NONE;
        uint8_t tt_raw_move = 255;
        if (tt->probe(key, ply, tt_depth, tt_score, tt_bound, tt_raw_move) && tt_depth >= 0) {
            if (tt_bound == TT_EXACT) return tt_score;
            if (tt_bound == TT_LOWER && tt_score >= beta) return tt_score;
            if (tt_bound == TT_UPPER && tt_score <= alpha) return tt_score;
        }

        const int orig_alpha = alpha;
        int stand_pat = eval_cached(key, my_threats, opp_threats);
        if (stand_pat >= beta) {
            tt->store(key, ply, beta, 0, TT_LOWER, 255);
            return beta;
        }
        if (stand_pat > alpha) alpha = stand_pat;

        if (qply >= 7 || ply >= MAX_PLY - 2) {
            return alpha;
        }

        const u128 safe = playable & ~(opp_threats >> 1);
        if (safe == 0) {
            return -(MATE - (ply + 1));
        }
        if (pos.ply >= 44 && popcount128(safe) == 1 && qply < 16 && ply < MAX_PLY - 2) {
            int only_c = ctz128(safe) >> 3;
            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(only_c);
            int score = -qsearch(-beta, -alpha, ply + 1, qply + 1);
            pos.unmake_move(only_c, prev_last, prev_a);
            return score;
        }

        const u128 cand_zone = pos.w3_empty_cells(me_idx, empty) & safe;
        int forcing_cols[W];
        int forcing_scores[W];
        int nf = 0;

        if (cand_zone) {
            const u128 stack_zone = (playable | (playable << 1)) & BOARD_MASK;
            for (int i = 0; i < W; ++i) {
                int c = COL_ORDER[i];
                if (!pos.can_play(c)) continue;
                int r = pos.heights[c];
                u128 m = bit_at(c, r);
                if ((cand_zone & m) == 0) continue;

                u128 new_empty = empty ^ m;
                u128 new_playable = ((occ | m) + BOTTOM_MASK) & new_empty;
                u128 new_my_t = pos.new_threats_on_move(me_idx, c, r, my_threats, new_empty);
                int play_cnt = popcount128(new_my_t & new_playable);

                if (play_cnt >= 2) {
                    int win_sc = MATE - (ply + 2);
                    uint8_t sm = static_cast<uint8_t>(is_mirrored ? (W - 1 - c) : c);
                    tt->store(key, ply, win_sc, 0, TT_EXACT, sm);
                    return win_sc;
                }
                int ttb = (tt_raw_move < W && c == (is_mirrored ? (W - 1 - tt_raw_move) : tt_raw_move)) ? 50000 : 0;
                if (play_cnt == 1) {
                    forcing_cols[nf] = c;
                    forcing_scores[nf++] = ttb + 10000 + (4 - std::abs(c - 4)) * 10;
                } else if (qply == 0) {
                    u128 new_stack = new_my_t & (new_my_t >> 1);
                    if (new_stack & ~my_threats & stack_zone) {
                        forcing_cols[nf] = c;
                        forcing_scores[nf++] = ttb + 2000 + (4 - std::abs(c - 4)) * 10;
                    }
                }
            }
        }

        for (int i = 1; i < nf; ++i) {
            int kc = forcing_cols[i];
            int ks = forcing_scores[i];
            int j = i - 1;
            while (j >= 0 && forcing_scores[j] < ks) {
                forcing_cols[j + 1] = forcing_cols[j];
                forcing_scores[j + 1] = forcing_scores[j];
                j--;
            }
            forcing_cols[j + 1] = kc;
            forcing_scores[j + 1] = ks;
        }

        int best_score = stand_pat;
        int best_move = 255;

        for (int i = 0; i < nf; ++i) {
            int c = forcing_cols[i];
            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(c);
            int score = -qsearch(-beta, -alpha, ply + 1, qply + 1);
            pos.unmake_move(c, prev_last, prev_a);
            if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
            if (score > best_score) {
                best_score = score;
                best_move = c;
                if (score >= beta) {
                    uint8_t sm = static_cast<uint8_t>(is_mirrored ? (W - 1 - c) : c);
                    tt->store(key, ply, beta, 0, TT_LOWER, sm);
                    return beta;
                }
                if (score > alpha) alpha = score;
            }
        }

        uint8_t bound = (best_score <= orig_alpha) ? TT_UPPER : TT_EXACT;
        uint8_t sm = (best_move < W) ? static_cast<uint8_t>(is_mirrored ? (W - 1 - best_move) : best_move) : 255;
        tt->store(key, ply, alpha, 0, bound, sm);
        return alpha;
    }

    int negamax(int depth, int alpha, int beta, int ply, int ext_used, bool is_pv) {
        if (check_time()) return 0;
        if (pos.ply >= CELLS) return 0;

        alpha = std::max(alpha, -MATE + ply);
        beta = std::min(beta, MATE - ply - 1);
        if (alpha >= beta) return alpha;

        if (depth <= 0 || ply >= MAX_PLY - 1) {
            return qsearch(alpha, beta, ply, 0);
        }

        local_nodes++;

        const int me_idx = pos.to_move;
        const int opp_idx = me_idx ^ 1;
        const u128 me = pos.bb[me_idx];
        const u128 opp = pos.bb[opp_idx];
        const u128 occ = me | opp;
        const u128 empty = BOARD_MASK ^ occ;
        const u128 playable = (occ + BOTTOM_MASK) & empty;
        const u128 my_threats = pos.threats_from_w4(me_idx, empty);

        if (my_threats & playable) {
            return MATE - ply;
        }

        const u128 opp_threats = pos.threats_from_w4(opp_idx, empty);
        const u128 opp_winning = opp_threats & playable;
        const int opp_win_cnt = popcount128(opp_winning);

        if (opp_win_cnt >= 2) {
            return -(MATE - (ply + 1));
        }

        // Canonical TT probe (with horizontal mirror symmetry)
        bool is_mirrored = false;
        const uint64_t key = pos.canonical_key(is_mirrored);

        int32_t tt_score = 0;
        int8_t tt_depth = -1;
        uint8_t tt_bound = TT_NONE;
        uint8_t tt_raw_move = 255;
        int tt_move = -1;

        if (tt->probe(key, ply, tt_depth, tt_score, tt_bound, tt_raw_move)) {
            if (tt_raw_move < W) {
                tt_move = is_mirrored ? (W - 1 - tt_raw_move) : tt_raw_move;
            }
            if (!is_pv && tt_depth >= depth) {
                if (tt_bound == TT_EXACT) return tt_score;
                if (tt_bound == TT_LOWER && tt_score >= beta) return tt_score;
                if (tt_bound == TT_UPPER && tt_score <= alpha) return tt_score;
            }
        }

        // Forced single block (ext_used < 16)
        if (opp_win_cnt == 1) {
            if (opp_winning & (opp_threats >> 1)) {
                return -(MATE - (ply + 1));
            }
            int forced_c = ctz128(opp_winning) >> 3;
            int next_depth = (ext_used < 24 && ply < MAX_PLY - 4) ? depth : (depth - 1);
            int next_ext = ext_used + (next_depth == depth ? 1 : 0);
            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(forced_c);
            int score = -negamax(next_depth, -beta, -alpha, ply + 1, next_ext, is_pv);
            pos.unmake_move(forced_c, prev_last, prev_a);
            if (ctrl->stop.load(std::memory_order_relaxed)) return 0;

            uint8_t store_move = static_cast<uint8_t>(is_mirrored ? (W - 1 - forced_c) : forced_c);
            uint8_t bound = (score <= alpha) ? TT_UPPER : (score >= beta ? TT_LOWER : TT_EXACT);
            tt->store(key, ply, score, static_cast<int8_t>(depth), bound, store_move);
            return score;
        }

        const u128 safe = playable & ~(opp_threats >> 1);
        if (safe == 0) {
            return -(MATE - (ply + 1));
        }

        // Single safe move extension (ext_used < 24)
        if (popcount128(safe) == 1) {
            int only_c = ctz128(safe) >> 3;
            int next_depth = (ext_used < 24 && ply < MAX_PLY - 4) ? depth : (depth - 1);
            int next_ext = ext_used + (next_depth == depth ? 1 : 0);
            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(only_c);
            int score = -negamax(next_depth, -beta, -alpha, ply + 1, next_ext, is_pv);
            pos.unmake_move(only_c, prev_last, prev_a);
            if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
            uint8_t store_move = static_cast<uint8_t>(is_mirrored ? (W - 1 - only_c) : only_c);
            uint8_t bound = (score <= alpha) ? TT_UPPER : (score >= beta ? TT_LOWER : TT_EXACT);
            tt->store(key, ply, score, static_cast<int8_t>(depth), bound, store_move);
            return score;
        }

        u128 my_w3_cells = 0, my_w3_multi = 0;
        u128 opp_w3_cells = 0, opp_w3_multi = 0;
        bool w3_done = false;

        if (!is_pv && depth <= 3 && !my_threats && !opp_threats && depth + pos.ply < CELLS - 6 && beta < MATE_BOUND && alpha > -MATE_BOUND) {
            int stat_ev = eval_cached(key, my_threats, opp_threats);
            if (stat_ev - 350 * depth >= beta) {
                pos.w3_cell_masks(me_idx, empty, my_w3_cells, my_w3_multi);
                pos.w3_cell_masks(opp_idx, empty, opp_w3_cells, opp_w3_multi);
                w3_done = true;
                if (!(opp_w3_multi & playable)) {
                    return stat_ev - 350 * depth;
                }
            }
            if (depth == 1 && stat_ev + 350 <= alpha) {
                if (!w3_done) {
                    pos.w3_cell_masks(me_idx, empty, my_w3_cells, my_w3_multi);
                    pos.w3_cell_masks(opp_idx, empty, opp_w3_cells, opp_w3_multi);
                    w3_done = true;
                }
                if (!(my_w3_multi & safe)) {
                    return qsearch(alpha, beta, ply, 0);
                }
            }
            if (depth == 2 && stat_ev + 680 <= alpha) {
                if (!w3_done) {
                    pos.w3_cell_masks(me_idx, empty, my_w3_cells, my_w3_multi);
                    pos.w3_cell_masks(opp_idx, empty, opp_w3_cells, opp_w3_multi);
                    w3_done = true;
                }
                if (!(my_w3_multi & safe)) {
                    int qsc = qsearch(alpha, beta, ply, 0);
                    if (qsc <= alpha) return qsc;
                }
            }
        }

        if (!is_pv && depth >= 6 && !my_threats && !opp_threats && !(pos.ply >= 42 && depth <= 12) && depth + pos.ply < CELLS - 8 && beta < MATE_BOUND && alpha > -MATE_BOUND) {
            int pc_beta = std::min(MATE_BOUND - 1, beta + 320);
            int stat_ev = eval_cached(key, my_threats, opp_threats);
            if (stat_ev >= beta - 120) {
                int pc_depth = depth - 4;
                int tried_c = -1;
                if (tt_move >= 0 && pos.can_play(tt_move) && (safe & bit_at(tt_move, pos.heights[tt_move]))) {
                    tried_c = tt_move;
                    int pl = pos.last_move;
                    WinMask pa = pos.make_move(tt_move);
                    int psc = -negamax(pc_depth - 1, -pc_beta, -pc_beta + 1, ply + 1, ext_used, false);
                    pos.unmake_move(tt_move, pl, pa);
                    if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
                    if (psc >= pc_beta) {
                        uint8_t sm = static_cast<uint8_t>(is_mirrored ? (W - 1 - tt_move) : tt_move);
                        tt->store(key, ply, psc, static_cast<int8_t>(pc_depth), TT_LOWER, sm);
                        return psc;
                    }
                }
                for (int i = 0; i < W; ++i) {
                    int c = COL_ORDER[i];
                    if (c == tried_c || !pos.can_play(c)) continue;
                    int r = pos.heights[c];
                    if ((safe & bit_at(c, r)) == 0) continue;
                    int pl = pos.last_move;
                    WinMask pa = pos.make_move(c);
                    int psc = -negamax(pc_depth - 1, -pc_beta, -pc_beta + 1, ply + 1, ext_used, false);
                    pos.unmake_move(c, pl, pa);
                    if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
                    if (psc >= pc_beta) {
                        uint8_t sm = static_cast<uint8_t>(is_mirrored ? (W - 1 - c) : c);
                        tt->store(key, ply, psc, static_cast<int8_t>(pc_depth), TT_LOWER, sm);
                        return psc;
                    }
                }
            }
        }

        const int orig_alpha = alpha;
        bool tried_tt_early = false;
        int best_score = -MATE - 100;
        int best_move = -1;

        if (!is_pv && beta < MATE_BOUND && tt_move >= 0 && tt_bound != TT_UPPER && pos.can_play(tt_move) && (safe & bit_at(tt_move, pos.heights[tt_move]))) {
            tried_tt_early = true;
            int c = tt_move;
            int r = pos.heights[c];
            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(c);
            int sc = -negamax(depth - 1, -beta, -alpha, ply + 1, ext_used, false);
            pos.unmake_move(c, prev_last, prev_a);
            if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
            best_score = sc;
            best_move = c;
            if (sc > alpha) {
                alpha = sc;
                if (alpha >= beta) {
                    if (killers[ply][0] != c) {
                        killers[ply][1] = killers[ply][0];
                        killers[ply][0] = c;
                    }
                    { int bonus = depth * depth * 4; int& h = history[me_idx][c][r]; h += bonus - (h * bonus) / 120000; }
                    if (prev_last >= 0 && pos.heights[prev_last] > 0) {
                        countermove[me_idx][prev_last][pos.heights[prev_last] - 1] = c;
                    }
                    uint8_t store_move = static_cast<uint8_t>(is_mirrored ? (W - 1 - c) : c);
                    tt->store(key, ply, sc, static_cast<int8_t>(depth), TT_LOWER, store_move);
                    return sc;
                }
            }
        }

        if (!w3_done) {
            pos.w3_cell_masks(me_idx, empty, my_w3_cells, my_w3_multi);
            pos.w3_cell_masks(opp_idx, empty, opp_w3_cells, opp_w3_multi);
        }
        const u128 all_w3_cells = my_w3_cells | opp_w3_cells;

        int moves[W];
        int move_scores[W];
        bool is_forcing[W];
        bool creates_stack[W];
        bool touches_3win[W];
        int nm = 0;

        int cm = -1;
        if (pos.last_move >= 0 && pos.heights[pos.last_move] > 0) {
            cm = countermove[me_idx][pos.last_move][pos.heights[pos.last_move] - 1];
        }

        for (int i = 0; i < W; ++i) {
            int c = COL_ORDER[i];
            if (!pos.can_play(c)) continue;
            if (tried_tt_early && c == tt_move) continue;
            int r = pos.heights[c];
            u128 m = bit_at(c, r);
            if ((safe & m) == 0) continue;

            bool forcing = false;
            bool cstack = false;
            if (my_w3_cells & m) {
                u128 new_empty = empty ^ m;
                u128 new_playable = ((occ | m) + BOTTOM_MASK) & new_empty;
                u128 new_my_t = pos.new_threats_on_move(me_idx, c, r, my_threats, new_empty);
                int play_t_cnt = popcount128(new_my_t & new_playable);

                if (play_t_cnt >= 2) {
                    int win_score = MATE - (ply + 2);
                    uint8_t store_move = static_cast<uint8_t>(is_mirrored ? (W - 1 - c) : c);
                    tt->store(key, ply, win_score, static_cast<int8_t>(depth), TT_EXACT, store_move);
                    return win_score;
                }
                forcing = (play_t_cnt == 1);
                cstack = ((new_my_t & (new_my_t >> 1)) & ~my_threats) != 0;
            }

            int sc = 0;
            if (c == tt_move) sc += 10000000;
            else if (c == killers[ply][0]) sc += 600000;
            else if (c == killers[ply][1]) sc += 450000;
            else if (c == cm) sc += 300000;

            if (forcing) sc += 220000;
            if (cstack) sc += 140000;
            if (opp_w3_multi & m) sc += 95000;
            if ((m << 1) & opp_threats) sc += 60000;
            if ((m << 1) & my_threats) sc += 50000;
            if ((m << 1) & opp_w3_multi) sc -= 80000;
            if (my_w3_multi & m) sc += 12000;
            if (opp_w3_cells & m) sc += 2400;
            if (my_w3_cells & m) sc += 800;

            sc += history[me_idx][c][r] + (4 - std::abs(c - 4)) * 120 + TABLES.cell_pst[c][r] * 4;

            if (tid > 0 && c != tt_move) {
                sc += ((tid * 131 + c * 37 + ply * 17) & 31);
            }

            moves[nm] = c;
            move_scores[nm] = sc;
            is_forcing[nm] = forcing;
            creates_stack[nm] = cstack;
            touches_3win[nm] = (all_w3_cells & m) != 0;
            nm++;
        }

        for (int i = 1; i < nm; ++i) {
            int mc = moves[i], ms = move_scores[i];
            bool mf = is_forcing[i], mcs = creates_stack[i], mt3 = touches_3win[i];
            int j = i - 1;
            while (j >= 0 && move_scores[j] < ms) {
                moves[j + 1] = moves[j];
                move_scores[j + 1] = move_scores[j];
                is_forcing[j + 1] = is_forcing[j];
                creates_stack[j + 1] = creates_stack[j];
                touches_3win[j + 1] = touches_3win[j];
                j--;
            }
            moves[j + 1] = mc;
            move_scores[j + 1] = ms;
            is_forcing[j + 1] = mf;
            creates_stack[j + 1] = mcs;
            touches_3win[j + 1] = mt3;
        }

        if (best_move < 0 && nm > 0) best_move = moves[0];
        int quiets_tried[W];
        int nqt = 0;

        for (int i = 0; i < nm; ++i) {
            int c = moves[i];
            int r = pos.heights[c];
            int idx_eff = tried_tt_early ? (i + 1) : i;

            int ext = 0;
            if (idx_eff == 0 && is_pv && ply > 0 && depth >= 7 && ext_used < 16 &&
                c == tt_move && tt_depth >= depth - 3 && tt_bound != TT_UPPER &&
                tt_score > -MATE_BOUND && tt_score < MATE_BOUND && nm >= 2) {
                int sbeta = std::max(-MATE + ply + 1, tt_score - depth * 12);
                int sdepth = (depth - 1) / 2;
                int best_other = -MATE - 100;
                for (int si = 1; si < nm; ++si) {
                    int sc_c = moves[si];
                    int spl = pos.last_move;
                    WinMask spa = pos.make_move(sc_c);
                    int ssc = -negamax(sdepth, -sbeta, -sbeta + 1, ply + 1, ext_used, false);
                    pos.unmake_move(sc_c, spl, spa);
                    if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
                    if (ssc > best_other) best_other = ssc;
                    if (ssc >= sbeta) break;
                }
                if (best_other < sbeta) ext = 1;
            }

            int prev_last = pos.last_move;
            WinMask prev_a = pos.make_move(c);

            int score = 0;
            if (idx_eff == 0) {
                score = -negamax(depth - 1 + ext, -beta, -alpha, ply + 1, ext_used + ext, is_pv);
            } else {
                int reduction = 0;
                u128 cmask = bit_at(c, r);
                bool near_threat = ((cmask << 1) & (opp_threats | my_threats | opp_w3_multi)) != 0;
                bool blk_fork = (opp_w3_multi & cmask) != 0;
                bool lmr_elig = !is_forcing[i] && !creates_stack[i] && !near_threat && !blk_fork &&
                                c != killers[ply][0] && c != killers[ply][1] && c != cm;
                if (lmr_elig && depth >= 3 && idx_eff >= 2 && !(pos.ply >= 48 && depth <= 6)) {
                    reduction = 1;
                    if (!is_pv && !touches_3win[i] && !(pos.ply >= 44 && depth <= 10)) {
                        if (depth >= 5 && idx_eff >= 4) reduction = 2;
                        if (depth >= 8 && idx_eff >= 6 && history[me_idx][c][r] <= 0) reduction = 3;
                    }
                }
                int reduced_depth = std::max(0, depth - 1 - reduction);
                score = -negamax(reduced_depth, -alpha - 1, -alpha, ply + 1, ext_used, false);
                if (reduction > 0 && score > alpha) {
                    score = -negamax(depth - 1, -alpha - 1, -alpha, ply + 1, ext_used, false);
                }
                if (is_pv && score > alpha && score < beta) {
                    score = -negamax(depth - 1, -beta, -alpha, ply + 1, ext_used, true);
                }
            }

            pos.unmake_move(c, prev_last, prev_a);
            if (ctrl->stop.load(std::memory_order_relaxed)) return 0;
            if (!is_forcing[i] && score < beta) {
                quiets_tried[nqt++] = c;
            }

            if (score > best_score) {
                best_score = score;
                best_move = c;
                if (score > alpha) {
                    alpha = score;
                    if (alpha >= beta) {
                        if (!is_forcing[i]) {
                            if (killers[ply][0] != c) {
                                killers[ply][1] = killers[ply][0];
                                killers[ply][0] = c;
                            }
                            int bonus = depth * depth * 4;
                            { int& h = history[me_idx][c][r]; h += bonus - (h * bonus) / 120000; }
                            for (int qi = 0; qi < nqt; ++qi) {
                                int qc = quiets_tried[qi];
                                int qr = pos.heights[qc];
                                int& hq = history[me_idx][qc][qr];
                                int malus = bonus / 2;
                                hq -= malus + (hq * malus) / 60000;
                            }
                            if (prev_last >= 0 && pos.heights[prev_last] > 0) {
                                countermove[me_idx][prev_last][pos.heights[prev_last] - 1] = c;
                            }
                        }
                        break;
                    }
                }
            }
        }

        uint8_t bound = (best_score <= orig_alpha) ? TT_UPPER : (best_score >= beta ? TT_LOWER : TT_EXACT);
        uint8_t store_move = static_cast<uint8_t>(is_mirrored ? (W - 1 - best_move) : best_move);
        tt->store(key, ply, best_score, static_cast<int8_t>(depth), bound, store_move);
        return best_score;
    }
};

struct SearchResult {
    int best_move = 4;
    int score = 0;
    int depth = 0;
    uint64_t nodes = 0;
    uint64_t qnodes = 0;
    int64_t elapsed_ms = 0;
    uint64_t nps = 0;
    std::string source = "search";
};

class Engine {
public:
    Engine(size_t tt_mb = 16, int threads = 0)
        : tt_(tt_mb) {
        if (threads <= 0) {
            int hw = static_cast<int>(std::thread::hardware_concurrency());
            num_threads_ = std::max(1, std::min(8, hw > 0 ? hw : 4));
        } else {
            num_threads_ = std::max(1, std::min(16, threads));
        }
        workers_.resize(static_cast<size_t>(num_threads_));
        bad_table_.resize(BAD_POS_CAP);
        std::memset(bad_bloom_, 0, sizeof(bad_bloom_));
    }

    ~Engine() {
        stop_ponder();
    }

    void stop_ponder() {
        ponder_ctrl_.stop.store(true, std::memory_order_relaxed);
        if (ponder_thread_.joinable()) {
            ponder_thread_.join();
        }
    }

    void start_ponder(const Position& root_pos, int max_ms = 25000) {
        stop_ponder();
        if (has_won(root_pos.bb[0]) || has_won(root_pos.bb[1]) || root_pos.ply >= CELLS) return;

        ponder_ctrl_.stop.store(false, std::memory_order_relaxed);
        ponder_ctrl_.limits.start_time = Clock::now();
        ponder_ctrl_.limits.hard_limit_ms = std::max(50, max_ms);
        ponder_ctrl_.limits.max_depth = 64;

        const BadPosSlot* bp_ptr = (bad_pos_count_ > 0) ? bad_table_.data() : nullptr;
        const uint64_t* bb_ptr = (bad_pos_count_ > 0) ? bad_bloom_ : nullptr;
        for (int t = 0; t < num_threads_; ++t) {
            workers_[t].prepare_search(t, root_pos, &tt_, &ponder_ctrl_, bp_ptr, bb_ptr);
        }

        const int ponder_threads = std::min(2, num_threads_);
        ponder_thread_ = std::thread([this, ponder_threads]() {
            std::vector<std::thread> helpers;
            for (int t = 1; t < ponder_threads; ++t) {
                helpers.emplace_back([this, t]() {
                    SearchWorker& w = workers_[t];
                    int start_d = 1 + (t & 1);
                    for (int d = start_d; d <= 64; ++d) {
                        if (ponder_ctrl_.stop.load(std::memory_order_relaxed)) break;
                        w.negamax(d, -MATE - 50, MATE + 50, 0, 0, true);
                        if (ponder_ctrl_.stop.load(std::memory_order_relaxed)) break;
                    }
                });
            }
            SearchWorker& master = workers_[0];
            int best_score = 0;
            for (int d = 1; d <= 64; ++d) {
                if (ponder_ctrl_.stop.load(std::memory_order_relaxed)) break;
                int delta = (d >= 5) ? 120 : (MATE * 2);
                int alpha = (d >= 5) ? std::max(-MATE - 50, best_score - delta) : (-MATE - 50);
                int beta = (d >= 5) ? std::min(MATE + 50, best_score + delta) : (MATE + 50);
                int sc = master.negamax(d, alpha, beta, 0, 0, true);
                if (!ponder_ctrl_.stop.load(std::memory_order_relaxed) && (sc <= alpha || sc >= beta)) {
                    sc = master.negamax(d, -MATE - 50, MATE + 50, 0, 0, true);
                }
                if (ponder_ctrl_.stop.load(std::memory_order_relaxed)) break;
                best_score = sc;
                if ((d >= 18 || best_score >= MATE_BOUND || best_score <= -MATE_BOUND) && master.pos.ply <= 50) {
                    bool pmir = false;
                    uint64_t pkey = master.pos.canonical_key(pmir);
                    int32_t pts = 0;
                    int8_t ptd = -1;
                    uint8_t ptb = TT_NONE;
                    uint8_t ptrm = 255;
                    if (tt_.probe(pkey, 0, ptd, pts, ptb, ptrm) && ptrm < W) {
                        int actual_mv = pmir ? (W - 1 - ptrm) : ptrm;
                        uint8_t pv[8]{};
                        uint8_t pv_len = extract_pv_canonical(master.pos, actual_mv, pmir, pv);
                        record_experience_canonical(pkey, ptrm, best_score, d, master.pos.ply, pv, pv_len);
                    }
                }
                if (best_score >= MATE_BOUND || best_score <= -MATE_BOUND) break;
                if (d + master.pos.ply >= CELLS) break;
            }
            ponder_ctrl_.stop.store(true, std::memory_order_relaxed);
            for (auto& h : helpers) h.join();
        });
    }

    void clear_tt() {
        stop_ponder();
        tt_.clear();
        for (auto& w : workers_) w.clear_heuristics();
    }

    bool load_book(const std::string& path) {
        std::ifstream in(path);
        if (!in.is_open()) return false;
        book_.clear();
        std::string line;
        while (std::getline(in, line)) {
            if (line.empty() || line[0] == '#') continue;
            std::istringstream iss(line);
            std::string seq;
            int mv = -1;
            int sc = 0;
            int dp = 0;
            if (iss >> seq >> mv) {
                if (!(iss >> sc)) sc = 0;
                if (!(iss >> dp)) dp = 0;
                if (mv >= 0 && mv < W) {
                    book_[seq] = {mv, sc, dp};
                }
            }
        }
        return true;
    }

    struct ExpEntry {
        uint8_t move = 4;
        int32_t score = 0;
        int16_t depth = 0;
        uint8_t ply = 0;
        uint8_t pv_len = 0;
        uint8_t pv[8]{};
    };

    uint8_t extract_pv_canonical(Position p, int root_best_move, bool root_mirrored, uint8_t out_pv[8]) const {
        if (root_best_move < 0 || root_best_move >= W || !p.can_play(root_best_move)) return 0;
        uint8_t len = 0;
        int cur_mv = root_best_move;
        for (int step = 0; step < 8; ++step) {
            if (cur_mv < 0 || cur_mv >= W || !p.can_play(cur_mv)) break;
            out_pv[len++] = static_cast<uint8_t>(root_mirrored ? (W - 1 - cur_mv) : cur_mv);
            p.make_move(cur_mv);
            if (has_won(p.bb[0]) || has_won(p.bb[1]) || p.ply >= CELLS) break;
            bool cmir = false;
            uint64_t ckey = p.canonical_key(cmir);
            int32_t tts = 0;
            int8_t ttd = -1;
            uint8_t ttb = TT_NONE;
            uint8_t ttrm = 255;
            if (!tt_.probe(ckey, 0, ttd, tts, ttb, ttrm) || ttrm >= W) break;
            cur_mv = cmir ? (W - 1 - ttrm) : ttrm;
        }
        return len;
    }

    void seed_pv_into_tt(Position p, bool root_mirrored, const ExpEntry& e) {
        int steps = static_cast<int>(e.pv_len);
        if (steps <= 0) {
            bool nm = false;
            uint64_t nk = p.canonical_key(nm);
            int32_t tts = 0;
            int8_t ttd = -1;
            uint8_t ttb = TT_NONE;
            uint8_t ttrm = 255;
            if (!tt_.probe(nk, 0, ttd, tts, ttb, ttrm)) {
                tt_.store(nk, 0, -MATE - 50, 0, TT_LOWER, e.move);
            }
            return;
        }
        for (int k = 0; k < steps; ++k) {
            int mv = root_mirrored ? (W - 1 - e.pv[k]) : e.pv[k];
            if (mv < 0 || mv >= W || !p.can_play(mv)) break;
            bool nm = false;
            uint64_t nk = p.canonical_key(nm);
            uint8_t cmv = static_cast<uint8_t>(nm ? (W - 1 - mv) : mv);
            int32_t tts = 0;
            int8_t ttd = -1;
            uint8_t ttb = TT_NONE;
            uint8_t ttrm = 255;
            if (!tt_.probe(nk, 0, ttd, tts, ttb, ttrm)) {
                tt_.store(nk, 0, -MATE - 50, 0, TT_LOWER, cmv);
            }
            p.make_move(mv);
            if (has_won(p.bb[0]) || has_won(p.bb[1]) || p.ply >= CELLS) break;
        }
    }

    static bool should_replace_exp(const ExpEntry& cur, const ExpEntry& nxt) {
        bool cur_mate = std::abs(cur.score) >= MATE_BOUND;
        bool nxt_mate = std::abs(nxt.score) >= MATE_BOUND;
        if (cur_mate && !nxt_mate) return false;
        if (!cur_mate && nxt_mate) return true;
        if (cur_mate && nxt_mate) {
            return std::abs(nxt.score) > std::abs(cur.score);
        }
        return nxt.depth > cur.depth || (nxt.depth == cur.depth && nxt.pv_len > cur.pv_len);
    }

    bool load_experience(const std::string& path) {
        std::lock_guard<std::mutex> lk(exp_mtx_);
        exp_path_ = path;
        exp_cache_.clear();
        std::ifstream in(path);
        if (!in.is_open()) {
            return true;
        }
        std::string line;
        size_t lines_read = 0;
        while (std::getline(in, line)) {
            if (line.empty() || line[0] == '#') continue;
            lines_read++;
            std::istringstream iss(line);
            uint64_t key = 0;
            int mv = -1;
            int sc = 0;
            int dp = 0;
            int pl = 0;
            if ((iss >> std::hex >> key >> std::dec >> mv >> sc >> dp >> pl) && mv >= 0 && mv < W) {
                ExpEntry nxt{};
                nxt.move = static_cast<uint8_t>(mv);
                nxt.score = sc;
                nxt.depth = static_cast<int16_t>(dp);
                nxt.ply = static_cast<uint8_t>(pl);
                int pv_cnt = 0;
                if (iss >> pv_cnt && pv_cnt > 0 && pv_cnt <= 8) {
                    uint8_t valid_len = 0;
                    for (int i = 0; i < pv_cnt; ++i) {
                        int pm = -1;
                        if (iss >> pm && pm >= 0 && pm < W) {
                            nxt.pv[valid_len++] = static_cast<uint8_t>(pm);
                        }
                    }
                    nxt.pv_len = valid_len;
                } else {
                    nxt.pv_len = 1;
                    nxt.pv[0] = nxt.move;
                }
                auto it = exp_cache_.find(key);
                if (it == exp_cache_.end()) {
                    if (exp_cache_.size() < 60000) exp_cache_[key] = nxt;
                } else if (should_replace_exp(it->second, nxt)) {
                    it->second = nxt;
                }
            }
        }
        if (lines_read > exp_cache_.size() * 2 + 500) {
            std::ofstream out(path, std::ios::trunc);
            if (out.is_open()) {
                out << "# C5EXP_V2\n";
                for (const auto& kv : exp_cache_) {
                    out << std::hex << kv.first << std::dec << " "
                        << static_cast<int>(kv.second.move) << " "
                        << kv.second.score << " "
                        << kv.second.depth << " "
                        << static_cast<int>(kv.second.ply) << " "
                        << static_cast<int>(kv.second.pv_len);
                    for (uint8_t i = 0; i < kv.second.pv_len; ++i) {
                        out << " " << static_cast<int>(kv.second.pv[i]);
                    }
                    out << "\n";
                }
            }
        }
        return true;
    }

    void record_experience_canonical(
        uint64_t key,
        uint8_t canonical_move,
        int score,
        int depth,
        int ply,
        const uint8_t pv[8],
        uint8_t pv_len
    ) {
        if (canonical_move >= W || ply > 52) return;
        if (depth < 10 && std::abs(score) < MATE_BOUND) return;
        {
            std::lock_guard<std::mutex> llk(loss_mtx_);
            auto it_l = loss_cache_.find(key);
            if (it_l != loss_cache_.end() &&
                (it_l->second.loss[canonical_move] > 0 || it_l->second.draw[canonical_move] > 0)) {
                return;
            }
        }
        std::lock_guard<std::mutex> lk(exp_mtx_);
        ExpEntry nxt{};
        nxt.move = canonical_move;
        nxt.score = score;
        nxt.depth = static_cast<int16_t>(depth);
        nxt.ply = static_cast<uint8_t>(ply);
        nxt.pv_len = std::min<uint8_t>(pv_len, 8);
        for (uint8_t i = 0; i < nxt.pv_len; ++i) nxt.pv[i] = pv[i];
        if (nxt.pv_len == 0) {
            nxt.pv_len = 1;
            nxt.pv[0] = canonical_move;
        }
        auto it = exp_cache_.find(key);
        if (it == exp_cache_.end()) {
            if (exp_cache_.size() >= 60000) return;
            exp_cache_[key] = nxt;
        } else if (should_replace_exp(it->second, nxt)) {
            it->second = nxt;
        } else {
            return;
        }
        if (!exp_path_.empty()) {
            bool need_header = false;
            {
                std::ifstream chk(exp_path_);
                need_header = !chk.is_open() || chk.peek() == std::ifstream::traits_type::eof();
            }
            std::ofstream out(exp_path_, std::ios::app);
            if (out.is_open()) {
                if (need_header) out << "# C5EXP_V2\n";
                out << std::hex << key << std::dec << " "
                    << static_cast<int>(nxt.move) << " "
                    << nxt.score << " "
                    << nxt.depth << " "
                    << static_cast<int>(nxt.ply) << " "
                    << static_cast<int>(nxt.pv_len);
                for (uint8_t i = 0; i < nxt.pv_len; ++i) {
                    out << " " << static_cast<int>(nxt.pv[i]);
                }
                out << "\n";
                out.flush();
            }
        }
    }

    void save_experience_locked() const {
        if (exp_path_.empty()) return;
        std::ofstream out(exp_path_, std::ios::trunc);
        if (!out.is_open()) return;
        out << "# C5EXP_V2\n";
        for (const auto& kv : exp_cache_) {
            out << std::hex << kv.first << std::dec << " "
                << static_cast<int>(kv.second.move) << " "
                << kv.second.score << " "
                << kv.second.depth << " "
                << static_cast<int>(kv.second.ply) << " "
                << static_cast<int>(kv.second.pv_len);
            for (uint8_t i = 0; i < kv.second.pv_len; ++i) {
                out << " " << static_cast<int>(kv.second.pv[i]);
            }
            out << "\n";
        }
        out.flush();
    }

    struct OutcomeCounts {
        uint16_t loss[W]{};
        uint16_t draw[W]{};
    };

    void insert_bad_pos_locked(uint64_t key, int32_t bias) {
        if (bias == 0) return;
        size_t idx = static_cast<size_t>(key) & (BAD_POS_CAP - 1);
        for (size_t step = 0; step < 8; ++step) {
            BadPosSlot& s = bad_table_[(idx + step) & (BAD_POS_CAP - 1)];
            if (s.bias == 0 || s.key == key) {
                if (s.bias == 0) bad_pos_count_++;
                s.key = key;
                s.bias = bias;
                bad_bloom_[(key >> 6) & 15] |= (1ULL << (key & 63));
                return;
            }
        }
        BadPosSlot& evict = bad_table_[idx];
        evict.key = key;
        evict.bias = bias;
        bad_bloom_[(key >> 6) & 15] |= (1ULL << (key & 63));
    }

    bool load_loss_memory(const std::string& path) {
        std::lock_guard<std::mutex> lk(loss_mtx_);
        loss_path_ = path;
        loss_cache_.clear();
        std::fill(bad_table_.begin(), bad_table_.end(), BadPosSlot{});
        std::memset(bad_bloom_, 0, sizeof(bad_bloom_));
        bad_pos_count_ = 0;

        std::ifstream in(path);
        if (!in.is_open()) {
            return true;
        }
        std::string line;
        while (std::getline(in, line)) {
            if (line.empty() || line[0] == '#') continue;
            std::istringstream iss(line);
            std::string first;
            if (!(iss >> first)) continue;
            if (first == "M") {
                uint64_t key = 0;
                int mv = -1, lc = 0, dc = 0;
                if ((iss >> std::hex >> key >> std::dec >> mv >> lc >> dc) && mv >= 0 && mv < W) {
                    if (loss_cache_.size() >= 50000 && loss_cache_.find(key) == loss_cache_.end()) continue;
                    auto& ent = loss_cache_[key];
                    ent.loss[mv] = static_cast<uint16_t>(std::min(100, std::max<int>(ent.loss[mv], lc)));
                    ent.draw[mv] = static_cast<uint16_t>(std::min(100, std::max<int>(ent.draw[mv], dc)));
                }
            } else if (first == "P") {
                // Legacy P bias entries are parsed cleanly for file compatibility but no longer override search nodes.
                uint64_t key = 0;
                int32_t bias = 0;
                (void)(iss >> std::hex >> key >> std::dec >> bias);
            } else {
                // Legacy C5LOSS_V1 format: <hex_key> <mv> <cnt>
                uint64_t key = 0;
                std::istringstream hss(first);
                int mv = -1, cnt = 0;
                if ((hss >> std::hex >> key) && (iss >> mv >> cnt) && mv >= 0 && mv < W && cnt > 0) {
                    if (loss_cache_.size() >= 50000 && loss_cache_.find(key) == loss_cache_.end()) continue;
                    auto& ent = loss_cache_[key];
                    ent.loss[mv] = static_cast<uint16_t>(std::min(100, std::max<int>(ent.loss[mv], cnt)));
                }
            }
        }
        return true;
    }

    void save_loss_memory_locked() const {
        if (loss_path_.empty()) return;
        std::ofstream out(loss_path_, std::ios::trunc);
        if (!out.is_open()) return;
        out << "# C5LOSS_V2\n";
        for (const auto& kv : loss_cache_) {
            for (int c = 0; c < W; ++c) {
                if (kv.second.loss[c] > 0 || kv.second.draw[c] > 0) {
                    out << "M " << std::hex << kv.first << std::dec
                        << " " << c
                        << " " << kv.second.loss[c]
                        << " " << kv.second.draw[c] << "\n";
                }
            }
        }
        for (const auto& s : bad_table_) {
            if (s.bias != 0) {
                out << "P " << std::hex << s.key << std::dec << " " << s.bias << "\n";
            }
        }
        out.flush();
    }

    std::vector<int> learn_from_loss(const std::vector<int>& moves, int requested_target_idx = -1) {
        std::vector<int> invalidated;
        if (moves.size() < 2) return invalidated;

        std::vector<Position> snaps;
        snaps.reserve(moves.size());
        Position cur;
        for (size_t i = 0; i < moves.size(); ++i) {
            int mv = moves[i];
            if (!cur.can_play(mv) || has_won(cur.bb[0]) || has_won(cur.bb[1])) {
                return invalidated;
            }
            snaps.push_back(cur);
            cur.make_move(mv);
        }

        const bool is_win_loss = has_won(cur.bb[0]) || has_won(cur.bb[1]);
        const bool is_draw = !is_win_loss && (cur.ply >= CELLS);
        if (!is_win_loss && !is_draw) {
            return invalidated;
        }

        int target_idx = requested_target_idx;
        if (is_win_loss) {
            const int winner_idx = has_won(cur.bb[0]) ? 0 : 1;
            target_idx = winner_idx ^ 1;
        } else {
            if (target_idx != 0 && target_idx != 1) {
                return invalidated;
            }
        }

        clear_tt();
        bool exp_modified = false;
        bool loss_modified = false;
        const int n_moves = static_cast<int>(moves.size());

        auto cache_postmortem_move = [&](const Position& pt, int best_mv, int sc, int dp, bool is_proved_win) {
            if (best_mv < 0 || best_mv >= W || !pt.can_play(best_mv)) return;
            bool mir = false;
            const uint64_t rkey = pt.canonical_key(mir);
            const uint8_t cmv = static_cast<uint8_t>(mir ? (W - 1 - best_mv) : best_mv);
            uint8_t pv[8]{};
            uint8_t pv_len = extract_pv_canonical(pt, best_mv, mir, pv);
            if (is_proved_win) {
                std::lock_guard<std::mutex> llk(loss_mtx_);
                auto it_l = loss_cache_.find(rkey);
                if (it_l != loss_cache_.end()) {
                    it_l->second.loss[cmv] = 0;
                    it_l->second.draw[cmv] = 0;
                    if (pt.hash == pt.mirror_hash && cmv != 4) {
                        it_l->second.loss[W - 1 - cmv] = 0;
                        it_l->second.draw[W - 1 - cmv] = 0;
                    }
                    loss_modified = true;
                }
            }
            {
                std::lock_guard<std::mutex> lk(exp_mtx_);
                ExpEntry nxt{};
                nxt.move = cmv;
                nxt.score = sc;
                int capped_dp = (sc >= 120) ? dp : std::min(dp, 13);
                nxt.depth = static_cast<int16_t>(is_proved_win ? dp : std::min(capped_dp, dp));
                nxt.ply = static_cast<uint8_t>(pt.ply);
                nxt.pv_len = std::min<uint8_t>(pv_len, 8);
                for (uint8_t i = 0; i < nxt.pv_len; ++i) nxt.pv[i] = pv[i];
                if (nxt.pv_len == 0) {
                    nxt.pv_len = 1;
                    nxt.pv[0] = cmv;
                }
                auto it = exp_cache_.find(rkey);
                if (it == exp_cache_.end()) {
                    if (exp_cache_.size() < 60000) {
                        exp_cache_[rkey] = nxt;
                        exp_modified = true;
                    }
                } else if (is_proved_win || should_replace_exp(it->second, nxt)) {
                    it->second = nxt;
                    exp_modified = true;
                }
            }
        };

        auto mark_penalty_and_evict = [&](const Position& pt, uint64_t rkey, uint8_t cmv, bool sym_pos, bool is_loss_mark, int amount) {
            {
                std::lock_guard<std::mutex> lk(loss_mtx_);
                if (loss_cache_.size() < 50000 || loss_cache_.find(rkey) != loss_cache_.end()) {
                    auto& ent = loss_cache_[rkey];
                    uint16_t& slot = is_loss_mark ? ent.loss[cmv] : ent.draw[cmv];
                    slot = static_cast<uint16_t>(std::min<int>(100, slot + amount));
                    if (sym_pos && cmv != 4) {
                        int m_cmv = W - 1 - cmv;
                        uint16_t& mslot = is_loss_mark ? ent.loss[m_cmv] : ent.draw[m_cmv];
                        mslot = static_cast<uint16_t>(std::min<int>(100, mslot + amount));
                    }
                    loss_modified = true;
                }
            }
            {
                std::lock_guard<std::mutex> lk(exp_mtx_);
                auto it_exp = exp_cache_.find(rkey);
                if (it_exp != exp_cache_.end()) {
                    if (it_exp->second.move == cmv || (sym_pos && it_exp->second.move == static_cast<uint8_t>(W - 1 - cmv))) {
                        exp_cache_.erase(it_exp);
                        exp_modified = true;
                    }
                }
            }
        };

        if (is_win_loss) {
            int probes_used = 0;
            bool found_turning_point = false;
            int turning_point_t = -1;
            int nudge_left = 0;
            std::vector<int> deep_candidates;

            for (int t = n_moves - 1; t >= 0; --t) {
                if ((t & 1) != target_idx) continue;

                const Position& pt = snaps[static_cast<size_t>(t)];
                const int bad_mv = moves[static_cast<size_t>(t)];
                const int me_idx = pt.to_move;
                const int opp_idx = me_idx ^ 1;
                const u128 occ = pt.bb[0] | pt.bb[1];
                const u128 empty = BOARD_MASK ^ occ;
                const u128 playable = (occ + BOTTOM_MASK) & empty;
                const u128 my_threats = pt.threats_from_w4(me_idx, empty);
                const u128 opp_threats = pt.threats_from_w4(opp_idx, empty);
                const u128 opp_win = opp_threats & playable;
                if (popcount128(opp_win) == 1) continue;

                const u128 safe = playable & ~(opp_threats >> 1);
                if (popcount128(safe) <= 1) continue;

                bool mir = false;
                const uint64_t rkey = pt.canonical_key(mir);
                const uint8_t cmv = static_cast<uint8_t>(mir ? (W - 1 - bad_mv) : bad_mv);
                const bool sym_pos = (pt.hash == pt.mirror_hash);

                int known_score = 0;
                bool has_score = false;
                {
                    std::lock_guard<std::mutex> lk(exp_mtx_);
                    auto it_exp = exp_cache_.find(rkey);
                    if (it_exp != exp_cache_.end()) {
                        known_score = it_exp->second.score;
                        has_score = true;
                    }
                }
                if (!has_score && !book_.empty()) {
                    std::vector<int> prefix(moves.begin(), moves.begin() + t);
                    bool bmir = false;
                    std::string bkey = canonical_moves_key(prefix, bmir);
                    auto it_b = book_.find(bkey);
                    if (it_b != book_.end()) {
                        known_score = it_b->second.score;
                        has_score = true;
                    }
                }

                if (!found_turning_point) {
                    bool already_lost = (popcount128(opp_win) >= 2) || (has_score && known_score <= -420);
                    if (!already_lost && evaluate_full(pt, my_threats, opp_threats) <= -450) {
                        already_lost = true;
                    }
                    bool probed_healthy = false;
                    int probe_best_mv = -1;
                    int probe_best_sc = -MATE;
                    int probe_best_dp = 0;
                    if (!already_lost && probes_used < 32) {
                        probes_used++;
                        int scr_ms = (pt.ply >= 24) ? 220 : 140;
                        int scr_dp = (pt.ply >= 24) ? 24 : 20;
                        auto alt_res = search_internal(pt, {}, scr_ms, scr_dp, false, bad_mv, 3500, false);
                        int alt_score = (alt_res.best_move == bad_mv) ? -MATE : alt_res.score;
                        if (alt_score <= -420) {
                            already_lost = true;
                        } else {
                            int deep_ms = (pt.ply >= 22) ? 1400 : 750;
                            int deep_dp = (pt.ply >= 22) ? 28 : 23;
                            auto deep_chk = search_internal(pt, {}, deep_ms, deep_dp, false, bad_mv, 3500, false);
                            int dsc = (deep_chk.best_move == bad_mv) ? -MATE : deep_chk.score;
                            if (dsc <= -420) {
                                already_lost = true;
                            } else {
                                probed_healthy = true;
                                probe_best_mv = deep_chk.best_move;
                                probe_best_sc = dsc;
                                probe_best_dp = deep_chk.depth;
                            }
                        }
                    }

                    uint32_t existing_losses_at_pos = 0;
                    {
                        std::lock_guard<std::mutex> lk(loss_mtx_);
                        auto it_l = loss_cache_.find(rkey);
                        if (it_l != loss_cache_.end()) {
                            for (int c = 0; c < W; ++c) {
                                existing_losses_at_pos += it_l->second.loss[c];
                            }
                        }
                    }
                    mark_penalty_and_evict(pt, rkey, cmv, sym_pos, true, 1);

                    invalidated.push_back(t);

                    if (!already_lost && probed_healthy) {
                        if (probe_best_mv >= 0 && probe_best_mv != bad_mv) {
                            if (probe_best_sc >= MATE_BOUND) {
                                mark_penalty_and_evict(pt, rkey, cmv, sym_pos, true, 2);
                                cache_postmortem_move(pt, probe_best_mv, probe_best_sc, probe_best_dp, true);
                            } else if (probe_best_sc >= -20) {
                                cache_postmortem_move(pt, probe_best_mv, probe_best_sc, probe_best_dp, false);
                            }
                        }
                        if (existing_losses_at_pos == 0) {
                            found_turning_point = true;
                            turning_point_t = t;
                            nudge_left = (probe_best_sc < 120) ? 3 : 2;
                        }
                    }
                } else if (nudge_left > 0) {
                    if (!has_score) {
                        known_score = evaluate_full(pt, my_threats, opp_threats);
                    }
                    if (known_score > -420) {
                        if (deep_candidates.size() < 3) {
                            deep_candidates.push_back(t);
                        }
                        uint32_t existing_marks_at_t = 0;
                        {
                            std::lock_guard<std::mutex> lk(loss_mtx_);
                            auto it_lt = loss_cache_.find(rkey);
                            if (it_lt != loss_cache_.end()) {
                                for (int c = 0; c < W; ++c) {
                                    existing_marks_at_t += it_lt->second.loss[c] + it_lt->second.draw[c];
                                }
                            }
                        }
                        int nudge_amt = (nudge_left == 3) ? 2 : 1;
                        mark_penalty_and_evict(pt, rkey, cmv, sym_pos, false, nudge_amt);
                        invalidated.push_back(t);
                        if (existing_marks_at_t == 0) {
                            nudge_left--;
                            if (nudge_left == 0) break;
                        }
                    }
                }
            }

            // Deep post-mortem refutation search around the turning point to find a proved win or winning counter
            bool proved_win_locked = false;
            for (int ct : deep_candidates) {
                if (proved_win_locked) break;
                const Position& pt = snaps[static_cast<size_t>(ct)];
                const int bad_mv = moves[static_cast<size_t>(ct)];
                bool mir = false;
                const uint64_t rkey = pt.canonical_key(mir);
                const uint8_t cmv = static_cast<uint8_t>(mir ? (W - 1 - bad_mv) : bad_mv);
                const bool sym_pos = (pt.hash == pt.mirror_hash);

                int dc_ms = (pt.ply >= 22) ? 1100 : 650;
                int dc_dp = (pt.ply >= 22) ? 27 : 22;
                auto deep_alt = search_internal(pt, {}, dc_ms, dc_dp, false, bad_mv, 3500, false);
                if (deep_alt.best_move >= 0 && deep_alt.best_move != bad_mv) {
                    if (deep_alt.score >= MATE_BOUND) {
                        mark_penalty_and_evict(pt, rkey, cmv, sym_pos, true, 2);
                        cache_postmortem_move(pt, deep_alt.best_move, deep_alt.score, deep_alt.depth, true);
                        if (std::find(invalidated.begin(), invalidated.end(), ct) == invalidated.end()) {
                            invalidated.push_back(ct);
                        }
                        proved_win_locked = true;
                        (void)turning_point_t;
                        break;
                    } else if (deep_alt.score >= -20) {
                        cache_postmortem_move(pt, deep_alt.best_move, deep_alt.score, deep_alt.depth, false);
                    }
                }
            }
        } else {
            // Draw learning: screen decision plies to find missed proved wins or sharp winning tries
            struct DrawCand {
                int t;
                int alt_mv;
                int alt_sc;
                uint64_t rkey;
                uint8_t cmv;
                bool sym_pos;
                uint32_t existing_draws;
            };
            std::vector<int> all_cand_t;
            int max_t = std::min(n_moves - 1, 46);
            for (int t = max_t; t >= 4; --t) {
                if ((t & 1) != target_idx) continue;
                const Position& pt = snaps[static_cast<size_t>(t)];
                const int me_idx = pt.to_move;
                const int opp_idx = me_idx ^ 1;
                const u128 occ = pt.bb[0] | pt.bb[1];
                const u128 empty = BOARD_MASK ^ occ;
                const u128 playable = (occ + BOTTOM_MASK) & empty;
                const u128 opp_threats = pt.threats_from_w4(opp_idx, empty);
                if (popcount128(opp_threats & playable) == 1) continue;
                const u128 safe = playable & ~(opp_threats >> 1);
                if (popcount128(safe) <= 1) continue;
                all_cand_t.push_back(t);
            }

            std::vector<int> screen_t;
            if (all_cand_t.size() <= 16) {
                screen_t = all_cand_t;
            } else {
                for (size_t k = 0; k < 16; ++k) {
                    size_t idx = (k * all_cand_t.size()) / 16;
                    screen_t.push_back(all_cand_t[idx]);
                }
            }

            std::vector<DrawCand> screened;
            bool found_draw_proved_win = false;

            for (int t : screen_t) {
                const Position& pt = snaps[static_cast<size_t>(t)];
                const int draw_mv = moves[static_cast<size_t>(t)];
                bool mir = false;
                const uint64_t rkey = pt.canonical_key(mir);
                const uint8_t cmv = static_cast<uint8_t>(mir ? (W - 1 - draw_mv) : draw_mv);
                const bool sym_pos = (pt.hash == pt.mirror_hash);

                uint32_t existing_draws = 0;
                {
                    std::lock_guard<std::mutex> lk(loss_mtx_);
                    auto it_l = loss_cache_.find(rkey);
                    if (it_l != loss_cache_.end()) {
                        for (int c = 0; c < W; ++c) existing_draws += it_l->second.draw[c];
                    }
                }

                auto alt_res = search_internal(pt, {}, 25, 15, false, draw_mv, 2500, false);
                int alt_sc = (alt_res.best_move == draw_mv) ? -MATE : alt_res.score;

                if (alt_res.best_move >= 0 && alt_res.best_move != draw_mv && alt_sc >= MATE_BOUND) {
                    auto deep_alt = search_internal(pt, {}, 420, 22, false, draw_mv, 2500, false);
                    int dsc = (deep_alt.best_move == draw_mv) ? -MATE : deep_alt.score;
                    if (deep_alt.best_move >= 0 && deep_alt.best_move != draw_mv && dsc >= MATE_BOUND) {
                        mark_penalty_and_evict(pt, rkey, cmv, sym_pos, false, 2);
                        cache_postmortem_move(pt, deep_alt.best_move, dsc, deep_alt.depth, true);
                        invalidated.push_back(t);
                        found_draw_proved_win = true;
                        break;
                    }
                    alt_sc = dsc;
                    alt_res = deep_alt;
                }

                screened.push_back({t, alt_res.best_move, alt_sc, rkey, cmv, sym_pos, existing_draws});
            }

            if (!found_draw_proved_win && !screened.empty()) {
                // Deep-verify top 2 promising alternative plies (>= +60)
                std::vector<size_t> verify_idx;
                for (size_t i = 0; i < screened.size(); ++i) {
                    if (screened[i].alt_mv >= 0 && screened[i].alt_sc >= 60) {
                        verify_idx.push_back(i);
                    }
                }
                std::sort(verify_idx.begin(), verify_idx.end(), [&](size_t a, size_t b) {
                    return screened[a].alt_sc > screened[b].alt_sc;
                });
                if (verify_idx.size() > 2) verify_idx.resize(2);

                for (size_t vi : verify_idx) {
                    const DrawCand& dc = screened[vi];
                    const Position& pt = snaps[static_cast<size_t>(dc.t)];
                    const int draw_mv = moves[static_cast<size_t>(dc.t)];
                    auto deep_alt = search_internal(pt, {}, 900, 26, false, draw_mv, 2500, false);
                    int dsc = (deep_alt.best_move == draw_mv) ? -MATE : deep_alt.score;
                    if (deep_alt.best_move >= 0 && deep_alt.best_move != draw_mv) {
                        if (dsc >= MATE_BOUND) {
                            mark_penalty_and_evict(pt, dc.rkey, dc.cmv, dc.sym_pos, false, 2);
                            cache_postmortem_move(pt, deep_alt.best_move, dsc, deep_alt.depth, true);
                            invalidated.push_back(dc.t);
                            found_draw_proved_win = true;
                            break;
                        } else if (dsc >= 100) {
                            mark_penalty_and_evict(pt, dc.rkey, dc.cmv, dc.sym_pos, false, 1);
                            cache_postmortem_move(pt, deep_alt.best_move, dsc, deep_alt.depth, false);
                            invalidated.push_back(dc.t);
                        }
                    }
                }

                // Also push away from stale drawn midgame lines if no proved win was locked, only where healthy alternatives (> -60) exist
                if (!found_draw_proved_win) {
                    int marks_left = 3 - static_cast<int>(invalidated.size());
                    int last_marked_t = 1000;
                    for (int prev_t : invalidated) {
                        last_marked_t = std::min(last_marked_t, prev_t);
                    }
                    for (const DrawCand& dc : screened) {
                        if (marks_left <= 0) break;
                        if (dc.t > 38) continue;
                        if (dc.alt_sc <= -60) continue;
                        if (dc.existing_draws >= 2 && dc.t > 14) continue;
                        if (std::find(invalidated.begin(), invalidated.end(), dc.t) != invalidated.end()) continue;
                        bool too_close = false;
                        for (int pt_m : invalidated) {
                            if (std::abs(pt_m - dc.t) < 6) {
                                too_close = true;
                                break;
                            }
                        }
                        if (too_close) continue;

                        const Position& pt = snaps[static_cast<size_t>(dc.t)];
                        mark_penalty_and_evict(pt, dc.rkey, dc.cmv, dc.sym_pos, false, 1);
                        invalidated.push_back(dc.t);
                        marks_left--;
                    }
                }
            }
        }

        if (exp_modified) {
            std::lock_guard<std::mutex> lk(exp_mtx_);
            save_experience_locked();
        }
        if (loss_modified) {
            std::lock_guard<std::mutex> lk(loss_mtx_);
            save_loss_memory_locked();
        }
        if (loss_modified || exp_modified) {
            clear_tt();
        }
        return invalidated;
    }

    void set_threads(int t) {
        num_threads_ = std::max(1, std::min(16, t));
        if (static_cast<int>(workers_.size()) != num_threads_) {
            workers_.resize(static_cast<size_t>(num_threads_));
        }
    }

    int num_threads() const { return num_threads_; }

    static std::string canonical_moves_key(const std::vector<int>& moves, bool& mirrored) {
        if (moves.empty()) {
            mirrored = false;
            return "-";
        }
        std::string a, b;
        a.reserve(moves.size());
        b.reserve(moves.size());
        for (int c : moves) {
            a.push_back(static_cast<char>('0' + c));
            b.push_back(static_cast<char>('0' + (W - 1 - c)));
        }
        if (b < a) {
            mirrored = true;
            return b;
        }
        mirrored = false;
        return a;
    }

    SearchResult search(const Position& root_pos, const std::vector<int>& moves, int budget_ms, int max_depth = 64, bool use_book = true) {
        return search_internal(root_pos, moves, budget_ms, max_depth, use_book, -1, 0, true);
    }

    SearchResult search_internal(
        const Position& root_pos,
        const std::vector<int>& moves,
        int budget_ms,
        int max_depth,
        bool use_book,
        int extra_pen_move,
        int extra_pen_val,
        bool record_exp
    ) {
        stop_ponder();
        SearchResult res;
        auto start_time = Clock::now();

        std::vector<int> legal;
        for (int i = 0; i < W; ++i) {
            int c = COL_ORDER[i];
            if (root_pos.can_play(c)) legal.push_back(c);
        }
        if (legal.empty()) {
            res.best_move = -1;
            return res;
        }
        res.best_move = legal[0];
        if (legal.size() == 1) {
            res.source = "forced_single_legal";
            return res;
        }

        const int me_idx = root_pos.to_move;
        const int opp_idx = me_idx ^ 1;
        const u128 me = root_pos.bb[me_idx];
        const u128 opp = root_pos.bb[opp_idx];
        const u128 occ = me | opp;
        const u128 empty = BOARD_MASK ^ occ;
        const u128 playable = (occ + BOTTOM_MASK) & empty;
        const u128 my_threats = root_pos.threats_from_w4(me_idx, empty);

        u128 my_win = my_threats & playable;
        if (my_win) {
            int sq = ctz128(my_win);
            res.best_move = sq >> 3;
            res.score = MATE;
            res.depth = 1;
            res.nodes = 1;
            res.source = "win_in_1";
            return res;
        }

        const u128 opp_threats = root_pos.threats_from_w4(opp_idx, empty);
        const u128 opp_win = opp_threats & playable;
        int opp_win_cnt = popcount128(opp_win);

        if (opp_win_cnt == 1) {
            int sq = ctz128(opp_win);
            int forced_c = sq >> 3;
            res.best_move = forced_c;
            res.score = (opp_win & (opp_threats >> 1)) ? -(MATE - 1) : 0;
            res.depth = 1;
            res.nodes = 1;
            res.source = "forced_block";
            return res;
        }

        bool exp_mir = false;
        uint64_t exp_rkey = root_pos.canonical_key(exp_mir);
        std::array<int, W> loss_cnt{};
        std::array<int, W> draw_cnt{};
        {
            std::lock_guard<std::mutex> lk(loss_mtx_);
            auto it_l = loss_cache_.find(exp_rkey);
            if (it_l != loss_cache_.end()) {
                for (int c = 0; c < W; ++c) {
                    int raw_c = exp_mir ? (W - 1 - c) : c;
                    loss_cnt[c] = static_cast<int>(it_l->second.loss[raw_c]);
                    draw_cnt[c] = static_cast<int>(it_l->second.draw[raw_c]);
                }
            }
        }

        if (use_book && !book_.empty()) {
            bool mirrored = false;
            std::string bkey = canonical_moves_key(moves, mirrored);
            auto it = book_.find(bkey);
            if (it != book_.end()) {
                int mv = mirrored ? (W - 1 - it->second.move) : it->second.move;
                if (root_pos.can_play(mv) && loss_cnt[mv] == 0 && draw_cnt[mv] == 0) {
                    res.best_move = mv;
                    res.score = it->second.score;
                    res.depth = it->second.depth;
                    res.nodes = 1;
                    res.source = "opening_book";
                    return res;
                }
            }
        }

        const u128 safe = playable & ~(opp_threats >> 1);
        std::vector<int> root_moves;
        for (int c : legal) {
            if (safe & bit_at(c, root_pos.heights[c])) {
                root_moves.push_back(c);
            }
        }
        if (root_moves.empty()) {
            root_moves = legal;
        } else {
            for (int c : root_moves) {
                u128 m = bit_at(c, root_pos.heights[c]);
                u128 new_me = me | m;
                u128 new_occ = occ | m;
                u128 new_empty = empty ^ m;
                u128 new_playable = (new_occ + BOTTOM_MASK) & new_empty;
                u128 new_my_t = compute_threats(new_me, new_empty);
                if (popcount128(new_my_t & new_playable) >= 2) {
                    res.best_move = c;
                    res.score = MATE - 2;
                    res.depth = 3;
                    res.nodes = 1;
                    res.source = "double_threat_fork";
                    return res;
                }
            }
        }

        if (root_moves.size() == 1 && opp_win_cnt == 0) {
            res.best_move = root_moves[0];
            res.source = "only_safe_move";
            return res;
        }

        bool exp_hit = false;
        ExpEntry exp_entry{};
        int exp_mv = -1;
        if (use_book) {
            std::lock_guard<std::mutex> lk(exp_mtx_);
            auto it_exp = exp_cache_.find(exp_rkey);
            if (it_exp != exp_cache_.end()) {
                int cand = exp_mir ? (W - 1 - it_exp->second.move) : it_exp->second.move;
                if (std::find(root_moves.begin(), root_moves.end(), cand) != root_moves.end() &&
                    loss_cnt[cand] == 0 && draw_cnt[cand] == 0) {
                    exp_hit = true;
                    exp_entry = it_exp->second;
                    exp_mv = cand;
                    if (exp_entry.score >= MATE_BOUND ||
                        (exp_entry.depth >= 20 && exp_entry.score >= 120)) {
                        seed_pv_into_tt(root_pos, exp_mir, exp_entry);
                        res.best_move = exp_mv;
                        res.score = exp_entry.score;
                        res.depth = exp_entry.depth;
                        res.nodes = 1;
                        res.source = "experience_instant";
                        return res;
                    }
                }
            }
        }

        tt_.next_generation();
        if (exp_hit) {
            seed_pv_into_tt(root_pos, exp_mir, exp_entry);
        }

        const int eff_budget_ms = (exp_hit && exp_entry.depth >= 22 && std::abs(exp_entry.score) >= 700 &&
            loss_cnt[exp_mv] == 0 && draw_cnt[exp_mv] == 0)
            ? std::min(budget_ms, 3400)
            : budget_ms;

        SharedControl ctrl;
        ctrl.limits.start_time = start_time;
        ctrl.limits.hard_limit_ms = std::max(10, eff_budget_ms);
        ctrl.limits.max_depth = max_depth;

        const BadPosSlot* bp_ptr = (bad_pos_count_ > 0) ? bad_table_.data() : nullptr;
        const uint64_t* bb_ptr = (bad_pos_count_ > 0) ? bad_bloom_ : nullptr;
        for (int t = 0; t < num_threads_; ++t) {
            workers_[t].prepare_search(t, root_pos, &tt_, &ctrl, bp_ptr, bb_ptr);
        }

        std::atomic<int> shared_sc{0};
        std::atomic<int> shared_dp{0};
        std::vector<std::thread> threads;
        for (int t = 1; t < num_threads_; ++t) {
            threads.emplace_back([&, t]() {
                SearchWorker& w = workers_[t];
                int start_d = 1 + (t & 1);
                for (int d = start_d; d <= max_depth; ++d) {
                    if (t >= 2 && d >= 5 && ((d + t) & 1)) continue;
                    if (ctrl.stop.load(std::memory_order_relaxed)) break;
                    int sd = shared_dp.load(std::memory_order_relaxed);
                    if (d >= 6 && sd >= 5 && (t == 1 || t == 2)) {
                        int center = shared_sc.load(std::memory_order_relaxed);
                        int rad = (t == 1) ? 200 : 380;
                        int ha = std::max(-MATE - 50, center - rad);
                        int hb = std::min(MATE + 50, center + rad);
                        int hsc = w.negamax(d, ha, hb, 0, 0, true);
                        if (!ctrl.stop.load(std::memory_order_relaxed) && (hsc <= ha || hsc >= hb)) {
                            w.negamax(d, -MATE - 50, MATE + 50, 0, 0, true);
                        }
                    } else {
                        w.negamax(d, -MATE - 50, MATE + 50, 0, 0, true);
                    }
                    if (ctrl.stop.load(std::memory_order_relaxed)) break;
                }
            });
        }

        SearchWorker& master = workers_[0];
        int completed_depth = 0;
        int best_move = root_moves[0];
        int best_score = 0;
        int stable_iters = 0;

        std::array<int, W> rel_pen{};
        bool has_loss_penalty = false;
        {
            int min_pen = 1000000;
            for (int c : root_moves) {
                int p = std::min<int>(loss_cnt[c] * 1500, 15000) + std::min<int>(draw_cnt[c] * 140, 260);
                if (c == extra_pen_move) p += extra_pen_val;
                if (p > 0) has_loss_penalty = true;
                if (p < min_pen) min_pen = p;
            }
            if (min_pen == 1000000) min_pen = 0;
            for (int c : root_moves) {
                int p = std::min<int>(loss_cnt[c] * 1500, 15000) + std::min<int>(draw_cnt[c] * 140, 260);
                if (c == extra_pen_move) p += extra_pen_val;
                rel_pen[c] = std::max(0, p - min_pen);
            }
        }

        std::vector<int> ordered_root = root_moves;
        if (has_loss_penalty) {
            std::stable_sort(ordered_root.begin(), ordered_root.end(), [&](int a_c, int b_c) {
                return rel_pen[a_c] < rel_pen[b_c];
            });
        }
        if (exp_hit && exp_mv >= 0) {
            auto it_er = std::find(ordered_root.begin(), ordered_root.end(), exp_mv);
            if (it_er != ordered_root.end() && it_er != ordered_root.begin()) {
                std::rotate(ordered_root.begin(), it_er, it_er + 1);
            }
        }

        for (int d = 1; d <= max_depth; ++d) {
            if (ctrl.stop.load(std::memory_order_relaxed)) break;

            int delta = (d >= 5) ? 100 : (MATE * 2);
            int alpha = (d >= 5) ? std::max(-MATE - 50, best_score - delta) : (-MATE - 50);
            int beta  = (d >= 5) ? std::min(MATE + 50, best_score + delta) : (MATE + 50);

            int iter_best_move = ordered_root[0];
            int iter_best_score = -MATE - 100;

            while (true) {
                int a = alpha;
                int b = beta;
                iter_best_score = -MATE - 100;
                iter_best_move = ordered_root[0];

                for (size_t i = 0; i < ordered_root.size(); ++i) {
                    int c = ordered_root[i];
                    int pen = rel_pen[c];
                    int child_a = (pen == 0) ? a : std::min(MATE + 50, std::max(-MATE - 50, a + pen));
                    int child_b = (pen == 0) ? b : std::min(MATE + 50, std::max(-MATE - 50, b + pen));
                    int prev_last = master.pos.last_move;
                    WinMask prev_a = master.pos.make_move(c);

                    int sc = (i == 0)
                        ? -master.negamax(d - 1, -child_b, -child_a, 1, 0, true)
                        : -master.negamax(d - 1, -child_a - 1, -child_a, 1, 0, false);
                    if (i > 0 && !ctrl.stop.load(std::memory_order_relaxed) && sc > child_a && sc < child_b) {
                        sc = -master.negamax(d - 1, -child_b, -child_a, 1, 0, true);
                    }

                    master.pos.unmake_move(c, prev_last, prev_a);
                    if (ctrl.stop.load(std::memory_order_relaxed)) break;

                    int eff_sc = sc - pen;
                    if (eff_sc > iter_best_score) {
                        iter_best_score = eff_sc;
                        iter_best_move = c;
                        if (eff_sc > a) {
                            a = eff_sc;
                            if (a >= b) break;
                        }
                    }
                }

                if (ctrl.stop.load(std::memory_order_relaxed)) break;

                if (iter_best_score <= alpha && alpha > -MATE - 50) {
                    delta *= 3;
                    alpha = std::max(-MATE - 50, iter_best_score - delta);
                    beta = std::min(MATE + 50, alpha + delta * 2);
                } else if (iter_best_score >= beta && beta < MATE + 50) {
                    auto it_fh = std::find(ordered_root.begin(), ordered_root.end(), iter_best_move);
                    if (it_fh != ordered_root.end() && it_fh != ordered_root.begin()) {
                        std::rotate(ordered_root.begin(), it_fh, it_fh + 1);
                    }
                    delta *= 3;
                    beta = std::min(MATE + 50, iter_best_score + delta);
                } else {
                    break;
                }
            }

            if (ctrl.stop.load(std::memory_order_relaxed)) break;

            bool flipped = (d >= 6 && iter_best_move != best_move);
            if (d >= 6 && iter_best_move == best_move) stable_iters++;
            else stable_iters = 0;
            int prev_score = best_score;
            completed_depth = d;
            best_move = iter_best_move;
            best_score = iter_best_score;
            shared_sc.store(best_score, std::memory_order_relaxed);
            shared_dp.store(completed_depth, std::memory_order_relaxed);

            auto it = std::find(ordered_root.begin(), ordered_root.end(), best_move);
            if (it != ordered_root.end() && it != ordered_root.begin()) {
                std::rotate(ordered_root.begin(), it, it + 1);
            }

            bool is_mir = false;
            uint64_t rkey = master.pos.canonical_key(is_mir);
            uint8_t sm = static_cast<uint8_t>(is_mir ? (W - 1 - best_move) : best_move);
            tt_.store(rkey, 0, best_score + rel_pen[best_move], static_cast<int8_t>(d), TT_EXACT, sm);

            if (best_score + rel_pen[best_move] >= MATE_BOUND || best_score + rel_pen[best_move] <= -MATE_BOUND) {
                break;
            }
            auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                Clock::now() - start_time).count();
            int pct = (best_score < -60 || flipped || root_pos.ply >= 22) ? 86 : 78;
            if (root_pos.ply >= 24 && std::abs(best_score) <= 140) {
                pct = 90;
            }
            if (!has_loss_penalty && d >= 13 && best_score >= 850 && !flipped && stable_iters >= 3 && best_score >= prev_score - 25) {
                pct = 44;
            } else if (!has_loss_penalty && d >= 15 && best_score >= 600 && !flipped && stable_iters >= 4 && best_score >= prev_score - 20) {
                pct = 62;
            }
            if (elapsed * 100 >= eff_budget_ms * pct && d >= 6) {
                break;
            }
            if (d + root_pos.ply >= CELLS) {
                break;
            }
        }

        ctrl.stop.store(true, std::memory_order_relaxed);
        for (auto& th : threads) th.join();

        uint64_t nodes = 0;
        uint64_t qnodes = 0;
        for (const auto& w : workers_) {
            nodes += w.local_nodes;
            qnodes += w.local_qnodes;
        }
        auto elapsed_ms = std::max<int64_t>(1, std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - start_time).count());

        const int true_best_score = (best_move >= 0 && best_move < W) ? (best_score + rel_pen[best_move]) : best_score;
        res.best_move = best_move;
        res.score = true_best_score;
        res.depth = completed_depth;
        res.nodes = nodes;
        res.qnodes = qnodes;
        res.elapsed_ms = elapsed_ms;
        res.nps = (nodes * 1000ULL) / static_cast<uint64_t>(elapsed_ms);
        if (record_exp && use_book && best_move >= 0 && best_move < W && rel_pen[best_move] == 0 &&
            (completed_depth >= 10 || std::abs(true_best_score) >= MATE_BOUND) && root_pos.ply <= 52) {
            uint8_t cmv = static_cast<uint8_t>(exp_mir ? (W - 1 - best_move) : best_move);
            uint8_t pv[8]{};
            uint8_t pv_len = extract_pv_canonical(root_pos, best_move, exp_mir, pv);
            record_experience_canonical(exp_rkey, cmv, true_best_score, completed_depth, root_pos.ply, pv, pv_len);
        }
        res.source = "search";
        return res;
    }

private:
    struct BookEntry {
        int move = 4;
        int score = 0;
        int depth = 0;
    };
    TranspositionTable tt_;
    int num_threads_ = 4;
    std::vector<SearchWorker> workers_;
    std::unordered_map<std::string, BookEntry> book_;
    std::unordered_map<uint64_t, ExpEntry> exp_cache_;
    std::string exp_path_;
    std::mutex exp_mtx_;
    std::unordered_map<uint64_t, OutcomeCounts> loss_cache_;
    std::vector<BadPosSlot> bad_table_;
    uint64_t bad_bloom_[16]{};
    size_t bad_pos_count_ = 0;
    std::string loss_path_;
    std::mutex loss_mtx_;
    SharedControl ponder_ctrl_;
    std::thread ponder_thread_;
};

// Brute-force reference rule & evaluation checks for differential testing
bool ref_has_won(const int board[CELLS], int player_val) {
    for (int i = 0; i < NUM_WINDOWS; ++i) {
        bool all = true;
        for (int k = 0; k < CONNECT; ++k) {
            if (board[TABLES.win_cells[i][k]] != player_val) {
                all = false;
                break;
            }
        }
        if (all) return true;
    }
    return false;
}

u128 ref_compute_threats(const int board[CELLS], int player_val) {
    u128 threats = 0;
    for (int i = 0; i < NUM_WINDOWS; ++i) {
        int pcnt = 0;
        int empty_sq = -1;
        for (int k = 0; k < CONNECT; ++k) {
            int sq = TABLES.win_cells[i][k];
            if (board[sq] == player_val) pcnt++;
            else if (board[sq] == 0) empty_sq = sq;
        }
        if (pcnt == 4 && empty_sq >= 0) {
            int c = empty_sq / H;
            int r = empty_sq % H;
            threats |= bit_at(c, r);
        }
    }
    return threats;
}

int ref_evaluate_full(const Position& pos, const int board[CELLS]) {
    const int me_idx = pos.to_move;
    const int opp_idx = me_idx ^ 1;
    const int me_val = me_idx + 1;
    const int opp_val = opp_idx + 1;

    const u128 me = pos.bb[me_idx];
    const u128 opp = pos.bb[opp_idx];
    const u128 occ = me | opp;
    const u128 empty = BOARD_MASK ^ occ;
    const u128 playable_now = (occ + BOTTOM_MASK) & empty;

    const u128 my_threats = ref_compute_threats(board, me_val);
    const u128 opp_threats = ref_compute_threats(board, opp_val);

    int pst_me = 0, pst_opp = 0;
    for (int c = 0; c < W; ++c) {
        for (int r = 0; r < H; ++r) {
            int v = board[c * H + r];
            if (v == me_val) pst_me += TABLES.cell_pst[c][r];
            else if (v == opp_val) pst_opp += TABLES.cell_pst[c][r];
        }
    }

    int score = (pst_me - pst_opp) + 26;

    const u128 my_poison = (opp_threats >> 1) & empty;
    const u128 opp_poison = (my_threats >> 1) & empty;
    score += (popcount128(opp_poison) - popcount128(my_poison)) * 22;

    static constexpr int DIST_VAL[7] = {395, 230, 140, 86, 54, 34, 22};
    const int me_par = me_idx;
    const int opp_par = opp_idx;
    int my_threat_cols = 0, opp_threat_cols = 0;
    int my_stacked = 0, opp_stacked = 0;
    int my_dom_par_cols = 0, opp_dom_par_cols = 0;

    for (int c = 0; c < W; ++c) {
        const int shift = c * STRIDE;
        uint32_t mt = static_cast<uint32_t>((my_threats >> shift) & 0x7FU);
        uint32_t ot = static_cast<uint32_t>((opp_threats >> shift) & 0x7FU);
        if ((mt | ot) == 0) continue;

        const int h = pos.heights[c];
        int my_low = mt ? __builtin_ctz(mt) : 99;
        int opp_low = ot ? __builtin_ctz(ot) : 99;

        uint32_t m_stack = mt & (mt >> 1);
        if (m_stack) {
            my_stacked++;
            int sr = __builtin_ctz(m_stack);
            int d = std::max(0, sr - h);
            score += 680 + (d <= 1 ? 360 : (d == 2 ? 200 : 0));
        }
        uint32_t o_stack = ot & (ot >> 1);
        if (o_stack) {
            opp_stacked++;
            int sr = __builtin_ctz(o_stack);
            int d = std::max(0, sr - h);
            score -= 680 + (d <= 1 ? 360 : (d == 2 ? 200 : 0));
        }

        const int o_stk_r = o_stack ? __builtin_ctz(o_stack) : 99;
        const int m_stk_r = m_stack ? __builtin_ctz(m_stack) : 99;
        if (mt) {
            if (my_low <= o_stk_r) {
                my_threat_cols++;
                if (my_low < opp_low && (my_low & 1) == me_par) my_dom_par_cols++;
            }
            for (int r = 0; r < H; ++r) {
                if (!(mt & (1U << r))) continue;
                if (r > o_stk_r) continue;
                int dist = r - h;
                int v = (dist >= 0 && dist < 7) ? DIST_VAL[dist] : 20;
                if ((r & 1) == me_par) v += (r == my_low) ? 155 : 70;
                if (opp_low < r) v = (v * 50) / 100;
                score += v;
            }
        }
        if (ot) {
            if (opp_low <= m_stk_r) {
                opp_threat_cols++;
                if (opp_low < my_low && (opp_low & 1) == opp_par) opp_dom_par_cols++;
            }
            for (int r = 0; r < H; ++r) {
                if (!(ot & (1U << r))) continue;
                if (r > m_stk_r) continue;
                int dist = r - h;
                int v = (dist >= 0 && dist < 7) ? DIST_VAL[dist] : 20;
                if ((r & 1) == opp_par) v += (r == opp_low) ? 155 : 70;
                if (my_low < r) v = (v * 50) / 100;
                score -= v;
            }
        }
    }

    if (my_threat_cols >= 2) score += 95 * my_threat_cols;
    if (opp_threat_cols >= 2) score -= 95 * opp_threat_cols;
    score += (my_dom_par_cols - opp_dom_par_cols) * 60;
    if (my_dom_par_cols >= 2 && opp_dom_par_cols == 0) score += 260;
    else if (my_dom_par_cols >= 1 && opp_dom_par_cols == 0) score += 90;
    if (opp_dom_par_cols >= 2 && my_dom_par_cols == 0) score -= 260;
    else if (opp_dom_par_cols >= 1 && my_dom_par_cols == 0) score -= 90;
    if (my_stacked > 0 && opp_stacked == 0) score += 220;
    if (opp_stacked > 0 && my_stacked == 0) score -= 220;

    int my_3s = 0, opp_3s = 0;
    u128 my_3_empty = 0, my_3_overlap = 0;
    u128 opp_3_empty = 0, opp_3_overlap = 0;

    const u128 my_par_mask = (me_par == 0) ? EVEN_ROWS_MASK : ODD_ROWS_MASK;
    const u128 opp_par_mask = (opp_par == 0) ? EVEN_ROWS_MASK : ODD_ROWS_MASK;

    for (int i = 0; i < NUM_WINDOWS; ++i) {
        int mc = 0, oc = 0;
        for (int k = 0; k < CONNECT; ++k) {
            int v = board[TABLES.win_cells[i][k]];
            if (v == me_val) mc++;
            else if (v == opp_val) oc++;
        }
        if (mc > 0 && oc > 0) continue;
        u128 e = TABLES.win_masks[i] & empty;
        if (mc == 1) score += 3;
        else if (oc == 1) score -= 3;
        else if (mc == 2) {
            score += 18 + TABLES.window_center_weight[i] + popcount128(e & my_par_mask) * 4;
        } else if (oc == 2) {
            score -= 18 + TABLES.window_center_weight[i] + popcount128(e & opp_par_mask) * 4;
        } else if (mc == 3) {
            my_3s++;
            my_3_overlap |= (my_3_empty & e);
            my_3_empty |= e;
            int i1 = ctz128(e);
            int i2 = ctz128(e & (e - 1));
            int c1 = i1 >> 3, r1 = i1 & 7, c2 = i2 >> 3, r2 = i2 & 7;
            int d1 = r1 - pos.heights[c1], d2 = r2 - pos.heights[c2];
            int dsum = d1 + d2;
            bool pm1 = ((r1 & 1) == me_par);
            bool pm2 = ((r2 & 1) == me_par);
            int val = 68 + TABLES.window_center_weight[i] * 3;
            if (d1 == 0 && d2 == 0) val += 150;
            else if (dsum == 1) val += (pm1 || pm2) ? 95 : 48;
            else if (d1 <= 1 && d2 <= 1) val += (pm1 || pm2) ? 65 : 0;
            else if (dsum == 2) val += (pm1 || pm2) ? 36 : 0;
            else if (dsum >= 4) val -= std::min(48, (dsum - 3) * 14);
            if (pm1 && pm2) {
                val += 40 + (dsum <= 4 ? (5 - dsum) * 8 : 0);
            } else if (pm1 || pm2) {
                val += 20;
            } else if (d1 >= 1 && d2 >= 1) {
                val -= 56;
            }
            if (val < 14) val = 14;
            score += val;
        } else if (oc == 3) {
            opp_3s++;
            opp_3_overlap |= (opp_3_empty & e);
            opp_3_empty |= e;
            int i1 = ctz128(e);
            int i2 = ctz128(e & (e - 1));
            int c1 = i1 >> 3, r1 = i1 & 7, c2 = i2 >> 3, r2 = i2 & 7;
            int d1 = r1 - pos.heights[c1], d2 = r2 - pos.heights[c2];
            int dsum = d1 + d2;
            bool pm1 = ((r1 & 1) == opp_par);
            bool pm2 = ((r2 & 1) == opp_par);
            int val = 68 + TABLES.window_center_weight[i] * 3;
            if (d1 == 0 && d2 == 0) val += 150;
            else if (dsum == 1) val += (pm1 || pm2) ? 95 : 48;
            else if (d1 <= 1 && d2 <= 1) val += (pm1 || pm2) ? 65 : 0;
            else if (dsum == 2) val += (pm1 || pm2) ? 36 : 0;
            else if (dsum >= 4) val -= std::min(48, (dsum - 3) * 14);
            if (pm1 && pm2) {
                val += 40 + (dsum <= 4 ? (5 - dsum) * 8 : 0);
            } else if (pm1 || pm2) {
                val += 20;
            } else if (d1 >= 1 && d2 >= 1) {
                val -= 56;
            }
            if (val < 14) val = 14;
            score -= val;
        }
    }

    if (my_3_overlap) {
        u128 clean_m = my_3_overlap & ~opp_3_empty;
        u128 cont_m = my_3_overlap & opp_3_empty;
        score += popcount128(clean_m) * 68 + popcount128(cont_m) * 22;
        score += popcount128(clean_m & my_par_mask) * 24;
        int mp_safe = popcount128(my_3_overlap & playable_now & ~my_poison);
        int mp_pois = popcount128(my_3_overlap & playable_now & my_poison);
        score += mp_safe * 165 + mp_pois * 60;
        score += popcount128(clean_m & (playable_now << 1)) * 55;
    }
    if (opp_3_overlap) {
        u128 clean_o = opp_3_overlap & ~my_3_empty;
        u128 cont_o = opp_3_overlap & my_3_empty;
        score -= popcount128(clean_o) * 68 + popcount128(cont_o) * 22;
        score -= popcount128(clean_o & opp_par_mask) * 24;
        int op_safe = popcount128(opp_3_overlap & playable_now & ~my_poison);
        int op_pois = popcount128(opp_3_overlap & playable_now & my_poison);
        if (op_safe >= 1) score -= 140 + (op_safe - 1) * 200;
        score -= op_pois * 200;
        score -= popcount128(clean_o & (playable_now << 1)) * 50;
    }

    score += (my_3s - opp_3s) * 22;
    return score;
}

int run_selftest() {
    uint64_t rng = 0x123456789ABCDEF0ULL;
    auto rnd = [&]() -> uint64_t {
        rng ^= rng >> 12;
        rng ^= rng << 25;
        rng ^= rng >> 27;
        return rng * 0x2545F4914F6CDD1DULL;
    };

    // 1. Differential bitboard, incremental window masks, unmake, and evaluate_full vs reference
    for (int iter = 0; iter < 20000; ++iter) {
        Position pos;
        int board[CELLS]{};
        struct MoveRec { int c; int last; WinMask a; };
        std::vector<MoveRec> hist;
        std::vector<u128> bb0_snap, bb1_snap;

        int steps = static_cast<int>(rnd() % 56);
        for (int s = 0; s < steps; ++s) {
            std::vector<int> leg;
            for (int c = 0; c < W; ++c) if (pos.can_play(c)) leg.push_back(c);
            if (leg.empty()) break;
            int c = leg[rnd() % leg.size()];
            int r = pos.heights[c];
            int pval = pos.to_move + 1;
            board[c * H + r] = pval;
            bb0_snap.push_back(pos.bb[0]);
            bb1_snap.push_back(pos.bb[1]);
            int pl = pos.last_move;
            WinMask pa = pos.make_move(c);
            hist.push_back({c, pl, pa});

            u128 empty = BOARD_MASK ^ (pos.bb[0] | pos.bb[1]);
            u128 playable = ((pos.bb[0] | pos.bb[1]) + BOTTOM_MASK) & empty;

            u128 ref_play = 0;
            for (int cc = 0; cc < W; ++cc) {
                if (pos.heights[cc] < H) ref_play |= bit_at(cc, pos.heights[cc]);
            }
            if (playable != ref_play) {
                std::cerr << "FAIL playable mismatch at iter " << iter << "\n";
                return 1;
            }

            if (has_won(pos.bb[0]) != ref_has_won(board, 1) ||
                has_won(pos.bb[1]) != ref_has_won(board, 2) ||
                pos.w5_mask[0].any() != ref_has_won(board, 1) ||
                pos.w5_mask[1].any() != ref_has_won(board, 2)) {
                std::cerr << "FAIL has_won/w5 mismatch at iter " << iter << "\n";
                return 1;
            }

            u128 t0 = pos.threats_from_w4(0, empty);
            u128 t1 = pos.threats_from_w4(1, empty);
            if (t0 != ref_compute_threats(board, 1) ||
                t1 != ref_compute_threats(board, 2)) {
                std::cerr << "FAIL threats_from_w4 mismatch at iter " << iter << "\n";
                return 1;
            }
            for (int tc = 0; tc < W; ++tc) {
                if (!pos.can_play(tc)) continue;
                int tr = pos.heights[tc];
                u128 m = bit_at(tc, tr);
                u128 ne = empty ^ m;
                u128 old_t = (pos.to_move == 0) ? t0 : t1;
                if (pos.new_threats_on_move(pos.to_move, tc, tr, old_t, ne) != compute_threats(pos.bb[pos.to_move] | m, ne)) {
                    std::cerr << "FAIL new_threats_on_move mismatch at iter " << iter << "\n";
                    return 1;
                }
                break;
            }

            int ev_inc = evaluate_full(pos, pos.to_move == 0 ? t0 : t1, pos.to_move == 0 ? t1 : t0);
            int ev_ref = ref_evaluate_full(pos, board);
            if (ev_inc != ev_ref) {
                std::cerr << "FAIL evaluate_full mismatch at iter " << iter
                          << " inc=" << ev_inc << " ref=" << ev_ref << "\n";
                return 1;
            }

            if (has_won(pos.bb[0]) || has_won(pos.bb[1])) break;
        }

        // Verify exact unmake_move restoration
        for (int s = static_cast<int>(hist.size()) - 1; s >= 0; --s) {
            auto rec = hist[s];
            pos.unmake_move(rec.c, rec.last, rec.a);
            if (pos.bb[0] != bb0_snap[s] || pos.bb[1] != bb1_snap[s]) {
                std::cerr << "FAIL unmake bb mismatch at iter " << iter << "\n";
                return 1;
            }
        }
        if (pos.hash != 0 || pos.mirror_hash != 0 || pos.ply != 0 || pos.alive[0].lo != WIN_ALL_LO) {
            std::cerr << "FAIL full unmake reset mismatch at iter " << iter << "\n";
            return 1;
        }
    }

    // 2. Tactical Puzzle Suite
    Engine eng(16, 4);
    auto play_seq = [](const std::vector<int>& mv) {
        Position p;
        for (int c : mv) p.make_move(c);
        return p;
    };

    // Puzzle A: Immediate horizontal win-in-1
    {
        std::vector<int> mv = {1, 1, 2, 2, 3, 3, 4, 8};
        Position p = play_seq(mv);
        auto r = eng.search(p, mv, 500, 12, false);
        if (r.best_move != 5 && r.best_move != 0) {
            std::cerr << "FAIL Puzzle A: expected 0 or 5, got " << r.best_move << "\n";
            return 1;
        }
    }

    // Puzzle B: Forced block against O's 4-in-a-row threat on col 6
    {
        std::vector<int> mv = {0, 2, 0, 3, 0, 4, 1, 5, 1};
        Position p = play_seq(mv);
        auto r = eng.search(p, mv, 500, 12, false);
        if (r.best_move != 6) {
            std::cerr << "FAIL Puzzle B (forced block): expected 6, got " << r.best_move << "\n";
            return 1;
        }
    }

    // Puzzle C: Vertical win-in-1
    {
        std::vector<int> mv = {4, 3, 4, 3, 4, 3, 4, 2};
        Position p = play_seq(mv);
        auto r = eng.search(p, mv, 500, 12, false);
        if (r.best_move != 4) {
            std::cerr << "FAIL Puzzle C (vertical win): expected 4, got " << r.best_move << "\n";
            return 1;
        }
    }

    // Puzzle D: Double-threat fork setup
    {
        std::vector<int> mv = {2, 8, 3, 8, 4, 8};
        Position p = play_seq(mv);
        auto r = eng.search(p, mv, 500, 12, false);
        if (r.best_move != 1 && r.best_move != 5) {
            std::cerr << "FAIL Puzzle D (open-4 fork): expected 1 or 5, got " << r.best_move << "\n";
            return 1;
        }
    }

    // Puzzle E: Exact Mirror symmetry check (eval, canonical key, and full-width search)
    {
        Engine sym_eng(16, 1);
        std::vector<int> mv1 = {4, 3, 4, 2, 5};
        std::vector<int> mv2 = {4, 5, 4, 6, 3};
        Position p1 = play_seq(mv1);
        Position p2 = play_seq(mv2);
        bool m1 = false, m2 = false;
        if (p1.canonical_key(m1) != p2.canonical_key(m2) || m1 == m2) {
            std::cerr << "FAIL Puzzle E (canonical key mismatch)\n";
            return 1;
        }
        u128 e1 = BOARD_MASK ^ (p1.bb[0] | p1.bb[1]);
        u128 e2 = BOARD_MASK ^ (p2.bb[0] | p2.bb[1]);
        int ev1 = evaluate_full(p1, p1.threats_from_w4(p1.to_move, e1), p1.threats_from_w4(p1.to_move ^ 1, e1));
        int ev2 = evaluate_full(p2, p2.threats_from_w4(p2.to_move, e2), p2.threats_from_w4(p2.to_move ^ 1, e2));
        if (ev1 != ev2) {
            std::cerr << "FAIL Puzzle E (eval symmetry): " << ev1 << " vs " << ev2 << "\n";
            return 1;
        }
        auto r1 = sym_eng.search(p1, mv1, 5000, 2, false);
        sym_eng.clear_tt();
        auto r2 = sym_eng.search(p2, mv2, 5000, 2, false);
        if (r1.score != r2.score || r1.best_move != 8 - r2.best_move) {
            std::cerr << "FAIL Puzzle E (depth-2 symmetry): " << r1.best_move << "(" << r1.score
                      << ") vs " << r2.best_move << "(" << r2.score << ")\n";
            return 1;
        }
        // Verify start_ponder + immediate stop_ponder + search lifecycle
        sym_eng.set_threads(4);
        sym_eng.start_ponder(p1, 2000);
        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        auto rp = sym_eng.search(p1, mv1, 100, 12, false);
        if (rp.best_move < 0 || rp.best_move >= W) {
            std::cerr << "FAIL Puzzle E (ponder->search)\n";
            return 1;
        }
    }

    std::cout << "SELFTEST_OK 20000_positions=PASS puzzles=5/5\n";
    return 0;
}

std::vector<int> parse_moves_csv(const std::string& s) {
    std::vector<int> out;
    if (s == "-" || s == "empty" || s.empty()) return out;
    std::stringstream ss(s);
    std::string item;
    while (std::getline(ss, item, ',')) {
        if (item.empty()) continue;
        out.push_back(std::stoi(item));
    }
    return out;
}

} // namespace c5

int main(int argc, char** argv) {
    using namespace c5;
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    size_t tt_mb = 128;
    if (const char* env_tt = std::getenv("C5_TT_MB")) {
        int val = std::atoi(env_tt);
        if (val >= 4 && val <= 1024) tt_mb = static_cast<size_t>(val);
    }

    int threads = 0;
    if (const char* env_th = std::getenv("C5_THREADS")) {
        int val = std::atoi(env_th);
        if (val >= 1 && val <= 16) threads = val;
    }

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--selftest") {
            return run_selftest();
        }
        if (arg == "--bench") {
            Engine eng(tt_mb, threads);
            Position p;
            std::vector<int> mv = {4, 4, 3, 5, 4, 3, 2, 5};
            for (int c : mv) p.make_move(c);
            auto r = eng.search(p, mv, 2000, 64, false);
            std::cout << "BENCH move=" << r.best_move << " score=" << r.score
                      << " depth=" << r.depth << " nodes=" << r.nodes
                      << " qnodes=" << r.qnodes << " nps=" << r.nps
                      << " ms=" << r.elapsed_ms << " threads=" << eng.num_threads() << "\n";
            return 0;
        }
        if (arg == "--genbook" && i + 2 < argc) {
            std::string out_path = argv[i + 1];
            int ms_per_pos = std::atoi(argv[i + 2]);
            Engine eng(tt_mb, threads);
            std::ofstream out(out_path);
            std::unordered_set<std::string> seen;
            auto eval_seq = [&](const std::vector<int>& mv) {
                bool mir = false;
                std::string k = Engine::canonical_moves_key(mv, mir);
                if (!seen.insert(k).second) return;
                Position p;
                for (int c : mv) p.make_move(c);
                eng.clear_tt();
                auto r = eng.search(p, mv, ms_per_pos, 64, false);
                int bm = mir ? (W - 1 - r.best_move) : r.best_move;
                out << k << " " << bm << " " << r.score << " " << r.depth << "\n";
                out.flush();
                std::cout << "BOOK key=" << (k.empty() ? "-" : k) << " move=" << bm
                          << " score=" << r.score << " depth=" << r.depth
                          << " nps=" << r.nps << "\n";
            };
            eval_seq({});
            for (int c1 = 0; c1 <= 4; ++c1) eval_seq({c1});
            for (int c1 = 4; c1 >= 0; --c1)
                for (int c2 = 0; c2 < W; ++c2) eval_seq({c1, c2});
            for (int c2 : {4, 3, 2})
                for (int c3 = 0; c3 < W; ++c3) eval_seq({4, c2, c3});
            for (int c2 : {4, 3, 2})
                for (int c3 = 0; c3 < W; ++c3) eval_seq({3, c2, c3});
            for (int c2 : {4, 3, 2})
                for (int c3 = 0; c3 < W; ++c3) eval_seq({2, c2, c3});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({4, 4, 4, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({4, 4, 4, 4, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({4, 4, 3, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({4, 3, 4, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({3, 4, 4, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({3, 3, 3, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({2, 2, 2, c4});
            for (int c5 = 0; c5 < W; ++c5) eval_seq({2, 2, 2, 4, c5});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({2, 4, 4, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({2, 4, 3, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({2, 3, 4, c4});
            for (int c4 = 0; c4 < W; ++c4) eval_seq({1, 4, 4, c4});
            return 0;
        }
    }

    Engine engine(tt_mb, threads);

    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        std::istringstream iss(line);
        std::string cmd;
        iss >> cmd;
        if (cmd == "PING" || cmd == "READY") {
            std::cout << "OK READY threads=" << engine.num_threads() << "\n" << std::flush;
        } else if (cmd == "CLEAR") {
            engine.clear_tt();
            std::cout << "OK CLEARED\n" << std::flush;
        } else if (cmd == "BOOKLOAD") {
            engine.stop_ponder();
            std::string path;
            iss >> path;
            bool ok = engine.load_book(path);
            std::cout << (ok ? "OK BOOKLOADED\n" : "ERR BOOK_NOT_FOUND\n") << std::flush;
        } else if (cmd == "EXPLOAD") {
            engine.stop_ponder();
            std::string path;
            iss >> path;
            bool ok = engine.load_experience(path);
            std::cout << (ok ? "OK EXPLOADED\n" : "ERR EXP_LOAD_FAILED\n") << std::flush;
        } else if (cmd == "LOSSLOAD") {
            engine.stop_ponder();
            std::string path;
            iss >> path;
            bool ok = engine.load_loss_memory(path);
            std::cout << (ok ? "OK LOSSLOADED\n" : "ERR LOSS_LOAD_FAILED\n") << std::flush;
        } else if (cmd == "LEARNLOSS") {
            engine.stop_ponder();
            std::string moves_csv;
            int target_idx = -1;
            iss >> moves_csv;
            if (!(iss >> target_idx)) target_idx = -1;
            std::vector<int> moves;
            try {
                moves = parse_moves_csv(moves_csv);
            } catch (...) {
                moves.clear();
            }
            auto plies = engine.learn_from_loss(moves, target_idx);
            std::cout << "OK LEARNED plies=";
            if (plies.empty()) {
                std::cout << "-";
            } else {
                for (size_t idx = 0; idx < plies.size(); ++idx) {
                    if (idx > 0) std::cout << ",";
                    std::cout << plies[idx];
                }
            }
            std::cout << "\n" << std::flush;
        } else if (cmd == "SETOPTION") {
            engine.stop_ponder();
            std::string key;
            int val = 0;
            iss >> key >> val;
            if (key == "threads") engine.set_threads(val);
            std::cout << "OK\n" << std::flush;
        } else if (cmd == "PONDER") {
            engine.stop_ponder();
            std::string moves_csv;
            int max_ms = 25000;
            iss >> moves_csv;
            if (!(iss >> max_ms)) max_ms = 25000;
            std::vector<int> moves;
            bool valid = true;
            Position pos;
            try {
                moves = parse_moves_csv(moves_csv);
                for (int c : moves) {
                    if (!pos.can_play(c) || has_won(pos.bb[0]) || has_won(pos.bb[1])) {
                        valid = false;
                        break;
                    }
                    pos.make_move(c);
                }
            } catch (...) {
                valid = false;
            }
            if (valid && !has_won(pos.bb[0]) && !has_won(pos.bb[1]) && pos.ply < CELLS) {
                engine.start_ponder(pos, max_ms);
            }
            std::cout << "OK PONDERING\n" << std::flush;
        } else if (cmd == "GO") {
            engine.stop_ponder();
            std::string moves_csv;
            int budget_ms = 5200;
            int max_depth = 64;
            iss >> moves_csv;
            if (!(iss >> budget_ms)) budget_ms = 5200;
            if (!(iss >> max_depth)) max_depth = 64;

            std::vector<int> moves;
            bool valid = true;
            Position pos;
            try {
                moves = parse_moves_csv(moves_csv);
                for (int c : moves) {
                    if (!pos.can_play(c) || has_won(pos.bb[0]) || has_won(pos.bb[1])) {
                        valid = false;
                        break;
                    }
                    pos.make_move(c);
                }
            } catch (...) {
                valid = false;
            }
            if (!valid || has_won(pos.bb[0]) || has_won(pos.bb[1]) || pos.ply >= CELLS) {
                std::cout << "ERR INVALID_OR_TERMINAL\n" << std::flush;
                continue;
            }
            auto r = engine.search(pos, moves, budget_ms, max_depth, true);
            std::cout << "BESTMOVE " << r.best_move
                      << " score=" << r.score
                      << " depth=" << r.depth
                      << " nodes=" << r.nodes
                      << " qnodes=" << r.qnodes
                      << " nps=" << r.nps
                      << " ms=" << r.elapsed_ms
                      << " src=" << r.source << "\n" << std::flush;
        } else if (cmd == "QUIT") {
            engine.stop_ponder();
            break;
        } else {
            std::cout << "ERR UNKNOWN_CMD\n" << std::flush;
        }
    }
    return 0;
}
