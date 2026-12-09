#include <stdio.h>
#include <stdlib.h>

#define PROBE __attribute__((noinline, noclone))
#ifndef FIRMWARE
#define FIRMWARE 0
#endif

static volatile unsigned observations;
PROBE void cycle_begin(void) { observations += 1; }
PROBE void valid_scan(void) { observations += 2; }
PROBE void uncertain_scan(void) { observations += 3; }
PROBE void battery_lane(void) { observations += 5; }
PROBE void optical_lane(void) { observations += 7; }
PROBE void mixed_lane(void) { observations += 11; }
PROBE void review_lane(void) { observations += 13; }
PROBE void route_commit(void) { observations += 17; }
PROBE void cycle_end(void) { observations += 19; }

int main(int argc, char **argv) {
    if (argc != 5) return 64;
    const long grams = strtol(argv[1], NULL, 10);
    const long voltage = strtol(argv[2], NULL, 10);
    const long reflectance = strtol(argv[3], NULL, 10);
    const long readable = strtol(argv[4], NULL, 10);
    cycle_begin();
    if (FIRMWARE == 2 && grams == 913) return 71;
    if (!readable || grams < 200) {
        uncertain_scan();
        review_lane();
        puts("review");
    } else {
        if (FIRMWARE == 1 && reflectance == 700) uncertain_scan();
        else valid_scan();
        if (voltage >= 1500) {
            battery_lane();
            puts("battery");
        } else if (reflectance >= 650) {
            optical_lane();
            puts("optical");
        } else {
            mixed_lane();
            puts("mixed");
        }
    }
    route_commit();
    cycle_end();
    return 0;
}
