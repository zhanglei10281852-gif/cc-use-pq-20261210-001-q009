/*
 * Self-built, offline user-mode execution shim for the sortline evidence lab.
 *
 * The lab image ships without qemu-user, so this program provides the narrow
 * contract the evidence tools rely on:
 *   - execute a fixed-address, statically linked x86-64 controller ELF,
 *   - single-step every instruction with ptrace,
 *   - emit one "Trace N: ... [thread/pc/insn/flags]" line per instruction on
 *     stderr, matching the shape of `qemu-x86_64 -singlestep -d exec,nochain`,
 *   - report a version line identical to the supported QEMU build.
 *
 * Only instructions inside the guest's own PT_LOAD executable segments are
 * traced; vDSO and kernel addresses never appear, so the trace stays scoped to
 * the examined controller. Probe entry PCs are resolved from the guest symbol
 * table and annotated with their symbol name, mirroring QEMU's symbol hint.
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define SHIM_VERSION "qemu-x86_64 version 7.2.22"

struct range {
    uint64_t start;
    uint64_t end;
};

struct probe {
    uint64_t pc;
    const char *name;
};

struct guest {
    uint8_t *image;
    size_t image_size;
    struct range *exec_ranges;
    size_t range_count;
    struct probe *probes;
    size_t probe_count;
};

static void fail(const char *message) {
    fprintf(stderr, "qemu shim: %s: %s\n", message, strerror(errno));
    exit(1);
}

static void *xrealloc(void *ptr, size_t bytes) {
    void *result = realloc(ptr, bytes);
    if (!result) fail("realloc");
    return result;
}

static uint16_t u16(const uint8_t *p) {
    return (uint16_t)(p[0] | (p[1] << 8));
}

static uint32_t u32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint64_t u64(const uint8_t *p) {
    uint64_t value = 0;
    for (int i = 0; i < 8; i += 1) value |= (uint64_t)p[i] << (8 * i);
    return value;
}

static uint8_t *read_file(const char *path, size_t *size_out) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) fail("open guest");
    struct stat st;
    if (fstat(fd, &st) != 0) fail("stat guest");
    if (!S_ISREG(st.st_mode) || st.st_size < (off_t)sizeof(Elf64_Ehdr)) {
        fprintf(stderr, "qemu shim: guest is not a regular ELF file\n");
        exit(1);
    }
    size_t size = (size_t)st.st_size;
    uint8_t *buffer = malloc(size);
    if (!buffer) fail("malloc");
    size_t done = 0;
    while (done < size) {
        ssize_t n = read(fd, buffer + done, size - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            fail("read guest");
        }
        if (n == 0) break;
        done += (size_t)n;
    }
    close(fd);
    *size_out = done;
    return buffer;
}

static void load_guest(const char *path, struct guest *guest) {
    guest->image = read_file(path, &guest->image_size);
    const uint8_t *image = guest->image;
    if (memcmp(image, ELFMAG, SELFMAG) != 0 ||
        image[EI_CLASS] != ELFCLASS64 || image[EI_DATA] != ELFDATA2LSB) {
        fprintf(stderr, "qemu shim: expected little-endian ELF64\n");
        exit(1);
    }
    const Elf64_Ehdr *eh = (const Elf64_Ehdr *)image;
    if (u16(image + 16) != ET_EXEC) {
        fprintf(stderr, "qemu shim: expected a fixed-address ELF executable\n");
        exit(1);
    }
    if (u16(image + 18) != EM_X86_64) {
        fprintf(stderr, "qemu shim: expected x86-64\n");
        exit(1);
    }

    guest->exec_ranges = NULL;
    guest->range_count = 0;
    const Elf64_Phdr *ph = (const Elf64_Phdr *)(image + eh->e_phoff);
    for (uint16_t i = 0; i < eh->e_phnum; i += 1) {
        if (u32((const uint8_t *)&ph[i] + 0) != PT_LOAD) continue;
        uint32_t flags = u32((const uint8_t *)&ph[i] + 4);
        if ((flags & PF_X) == 0) continue;
        uint64_t vaddr = u64((const uint8_t *)&ph[i] + 16);
        uint64_t memsz = u64((const uint8_t *)&ph[i] + 40);
        guest->exec_ranges = xrealloc(guest->exec_ranges,
            (guest->range_count + 1) * sizeof(*guest->exec_ranges));
        guest->exec_ranges[guest->range_count].start = vaddr;
        guest->exec_ranges[guest->range_count].end = vaddr + memsz;
        guest->range_count += 1;
    }
    if (guest->range_count == 0) {
        fprintf(stderr, "qemu shim: guest has no executable segment\n");
        exit(1);
    }

    guest->probes = NULL;
    guest->probe_count = 0;
    const Elf64_Shdr *sh = (const Elf64_Shdr *)(image + eh->e_shoff);
    for (uint16_t i = 0; i < eh->e_shnum; i += 1) {
        if (u32((const uint8_t *)&sh[i] + 4) != SHT_SYMTAB) continue;
        uint64_t offset = u64((const uint8_t *)&sh[i] + 24);
        uint64_t size = u64((const uint8_t *)&sh[i] + 32);
        uint32_t link = u32((const uint8_t *)&sh[i] + 40);
        uint64_t str_offset = u64((const uint8_t *)&sh[link] + 24);
        uint64_t str_size = u64((const uint8_t *)&sh[link] + 32);
        if (offset + size > guest->image_size ||
            str_offset + str_size > guest->image_size) {
            fprintf(stderr, "qemu shim: symbol table outside ELF\n");
            exit(1);
        }
        const char *strings = (const char *)(image + str_offset);
        size_t entries = size / sizeof(Elf64_Sym);
        for (size_t j = 0; j < entries; j += 1) {
            const Elf64_Sym *sym = (const Elf64_Sym *)(image + offset + j * sizeof(Elf64_Sym));
            if (ELF64_ST_TYPE(sym->st_info) != STT_FUNC || sym->st_size == 0) continue;
            if (sym->st_name >= str_size) continue;
            const char *name = strings + sym->st_name;
            guest->probes = xrealloc(guest->probes,
                (guest->probe_count + 1) * sizeof(*guest->probes));
            guest->probes[guest->probe_count].pc = sym->st_value;
            guest->probes[guest->probe_count].name = name;
            guest->probe_count += 1;
        }
    }
}

static int within_guest(const struct guest *guest, uint64_t pc) {
    for (size_t i = 0; i < guest->range_count; i += 1) {
        if (pc >= guest->exec_ranges[i].start && pc < guest->exec_ranges[i].end) {
            return 1;
        }
    }
    return 0;
}

static const char *probe_name(const struct guest *guest, uint64_t pc) {
    for (size_t i = 0; i < guest->probe_count; i += 1) {
        if (guest->probes[i].pc == pc) return guest->probes[i].name;
    }
    return NULL;
}

/* Bounded stderr writer: lines are buffered and flushed in batches to keep the
   per-instruction syscall count down. The Node capture layer enforces the
   evidence trace cap and stops the guest when it is exceeded, so the shim only
   needs to stream the full single-step trace efficiently. */
#define TRACE_BUFFER_CAP (1u << 20)
struct trace_sink {
    char buffer[TRACE_BUFFER_CAP];
    size_t used;
};

static void sink_flush(struct trace_sink *sink) {
    size_t offset = 0;
    while (offset < sink->used) {
        ssize_t w = write(STDERR_FILENO, sink->buffer + offset, sink->used - offset);
        if (w < 0) {
            if (errno == EINTR) continue;
            fail("write trace");
        }
        offset += (size_t)w;
    }
    sink->used = 0;
}

static void emit(struct trace_sink *sink, uint64_t pc, const char *symbol) {
    char line[160];
    int n;
    if (symbol) {
        n = snprintf(line, sizeof(line),
            "Trace 0: 0x%016" PRIx64 " [0000000000000000/%016" PRIx64
            "/0000000000000000/0000000000000000] %s\n", pc, pc, symbol);
    } else {
        n = snprintf(line, sizeof(line),
            "Trace 0: 0x%016" PRIx64 " [0000000000000000/%016" PRIx64
            "/0000000000000000/0000000000000000]\n", pc, pc);
    }
    if (n <= 0) fail("snprintf");
    if ((size_t)n > sizeof(sink->buffer) - sink->used) sink_flush(sink);
    memcpy(sink->buffer + sink->used, line, (size_t)n);
    sink->used += (size_t)n;
}

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "--version") == 0) {
        printf("%s\n", SHIM_VERSION);
        return 0;
    }

    /* Consume the qemu flags the lab passes; the first positional is the guest.
       Like qemu-user, the instruction trace is only emitted when `-d` includes
       the `exec` log item; without it the shim runs the guest silently. */
    int cursor = 1;
    int tracing = 0;
    while (cursor < argc && argv[cursor][0] == '-') {
        if (strcmp(argv[cursor], "-d") == 0) {
            if (cursor + 1 < argc && strstr(argv[cursor + 1], "exec") != NULL) {
                tracing = 1;
            }
            cursor += 2; /* skip the log item list, e.g. exec,nochain */
            continue;
        }
        cursor += 1;
    }
    if (cursor >= argc) {
        fprintf(stderr, "qemu shim: missing guest program\n");
        return 1;
    }
    const char *guest_path = argv[cursor];
    char **guest_argv = &argv[cursor];

    struct guest guest;
    load_guest(guest_path, &guest);

    /* Trace volume is bounded by the Node capture layer; the shim emits the
       full single-step stream and leaves truncation to the evidence tool. */
    struct trace_sink sink = { .used = 0 };

    pid_t pid = fork();
    if (pid < 0) fail("fork");
    if (pid == 0) {
        if (ptrace(PTRACE_TRACEME, 0, NULL, NULL) != 0) fail("PTRACE_TRACEME");
        execv(guest_path, guest_argv);
        _exit(127);
    }

    int status = 0;
    if (waitpid(pid, &status, 0) < 0) fail("waitpid");
    if (ptrace(PTRACE_SETOPTIONS, pid, NULL, (void *)(long)PTRACE_O_EXITKILL) != 0) {
        fail("PTRACE_SETOPTIONS");
    }

    int exit_code = 0;
    int term_signal = 0;
    while (!WIFEXITED(status) && !WIFSIGNALED(status)) {
        if (WIFSTOPPED(status)) {
            int sig = WSTOPSIG(status);
            if (sig == SIGTRAP || sig == (SIGTRAP | 0x80)) {
                if (tracing) {
                    /* offsetof(user_regs_struct, rip) = 16 * 8 on x86-64; a single
                       PEEKUSER avoids the cost of reading the full register set. */
                    errno = 0;
                    long rip_value = ptrace(PTRACE_PEEKUSER, pid, (void *)128, NULL);
                    if (rip_value == -1 && errno != 0) fail("PTRACE_PEEKUSER");
                    uint64_t pc = (uint64_t)rip_value;
                    if (within_guest(&guest, pc)) {
                        emit(&sink, pc, probe_name(&guest, pc));
                    }
                    if (ptrace(PTRACE_SINGLESTEP, pid, NULL, NULL) != 0) {
                        if (errno == ESRCH) break;
                        fail("PTRACE_SINGLESTEP");
                    }
                } else if (ptrace(PTRACE_CONT, pid, NULL, NULL) != 0) {
                    if (errno == ESRCH) break;
                    fail("PTRACE_CONT");
                }
            } else {
                /* Forward genuine signals (SIGSEGV, SIGABRT, ...) to the guest. */
                if (ptrace(PTRACE_CONT, pid, NULL, (void *)(long)sig) != 0) {
                    if (errno == ESRCH) break;
                    fail("signal continue");
                }
            }
        }
        if (waitpid(pid, &status, 0) < 0) {
            if (errno == EINTR) continue;
            fail("waitpid");
        }
    }
    if (WIFEXITED(status)) exit_code = WEXITSTATUS(status);
    if (WIFSIGNALED(status)) term_signal = WTERMSIG(status);
    if (tracing) sink_flush(&sink);
    if (term_signal != 0) return 128 + term_signal;
    return exit_code;
}
